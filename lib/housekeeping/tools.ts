import { tool } from "@opencode-ai/plugin"
import type { ToolContext } from "../compress/types"
import { finalizeSession } from "../compress/pipeline"
import type { CompressionBlock, SessionState, WithParts } from "../state"
import { saveSessionStateStrict } from "../state/persistence"
import {
    captureEligibleSourceMessages,
    projectEligibleSourceMessages,
    projectHousekeepingHistory,
} from "./history"
import { withSessionCoordinator } from "./coordinator"
import { activeHousekeepingEpisode, buildEntryGuidance, loadAndReconcileSession } from "./state"
import {
    LEAVE_QUALIFYING_OPERATIONS,
    type SharedOperationContext,
    type ToolExecutionContext,
} from "./types"
import type { HousekeepingEpisode } from "./episodes"
import { housekeepingHistoryEntry } from "./episodes"
import { createHousekeepingRepository, type HousekeepingEntry } from "./repository"
import type { CompressionReport, HousekeepingStaging } from "./staging"
import { persistHousekeepingCommit } from "./commit"
import { containsOrdinaryTool } from "./guard"

export const ENTER_HOUSEKEEPING_DESCRIPTION =
    "Enter housekeeping mode and return eligible ranges and maintenance guidance. Keep the mode active for the entire maintenance pass: memo updates, planned compression, and all summary edits across affected blocks. Call leave_housekeeping only after completing all intended changes. After a successful leave, run an ordinary non-housekeeping tool or wait for a new user message before entering again; assistant text, reasoning, and housekeeping reads do not permit re-entry."

export const LEAVE_HOUSEKEEPING_DESCRIPTION =
    "Commit the accumulated housekeeping draft and exit the mode. Finish all intended memo updates, compression, expansions, rewrites, version changes, and summary edits first. Preserve essential findings from housekeeping, then call leave_housekeeping once to publish all changes together. Do not leave between individual edits or blocks. Reading back the draft is optional."

async function loadSessionMessages(ctx: ToolContext, sessionID: string): Promise<WithParts[]> {
    const response = await ctx.client.session.messages({ path: { id: sessionID } })
    return response.data as WithParts[]
}

async function prepareToolSession(ctx: ToolContext, sessionID: string): Promise<WithParts[]> {
    return loadAndReconcileSession(ctx, sessionID)
}

function callIdentity(context: ToolExecutionContext): string | undefined {
    return context.callID || undefined
}

function historyEntry(
    state: SessionState,
    messageId: string,
    callId: string | undefined,
): HousekeepingEpisode | undefined {
    return callId
        ? state.housekeepingHistory.find(
              (episode) => episode.entryCallId === callId && episode.entryMessageId === messageId,
          )
        : undefined
}

function assertWorkSinceLastLeave(
    state: SessionState,
    messages: readonly WithParts[],
    context: ToolExecutionContext,
): void {
    const leaves = new Map<string, Set<string>>()
    for (const episode of state.housekeepingHistory) {
        if (episode.sessionId !== context.sessionID || episode.reverted || !episode.completed)
            continue
        const { leaveMessageId, leaveCallId } = episode.completed
        const calls = leaves.get(leaveMessageId) ?? new Set<string>()
        calls.add(leaveCallId)
        leaves.set(leaveMessageId, calls)
    }
    let needsWork = false
    // Raw source order matters, including sibling calls within one message.
    // Stop at this entry so later work cannot authorize an earlier invocation.
    scan: for (const message of messages) {
        if (message.info.role === "user") needsWork = false
        for (const part of message.parts) {
            if (part.type !== "tool") continue
            if (message.info.id === context.messageID && part.callID === context.callID) break scan
            if (leaves.get(message.info.id)?.has(part.callID)) {
                needsWork = true
            } else if (
                containsOrdinaryTool(part.tool, part.state.input) &&
                (part.state.status === "completed" || part.state.status === "error")
            ) {
                needsWork = false
            }
        }
    }
    if (needsWork)
        throw new Error(
            "Housekeeping just finished. Run an ordinary tool or wait for a new user message before entering housekeeping again.",
        )
}

async function fetchTodoItems(ctx: ToolContext, sessionID: string): Promise<unknown[] | undefined> {
    try {
        const response = await ctx.client.session.todo({ path: { id: sessionID } })
        if (response?.error) {
            ctx.logger.warn("Failed to fetch todo status for housekeeping entry", {
                error: String(response.error),
            })
            return undefined
        }
        if (!Array.isArray(response?.data)) {
            ctx.logger.warn("Failed to fetch todo status for housekeeping entry", {
                error: "Todo response data is missing or is not an array",
            })
            return undefined
        }
        return response.data
    } catch (error) {
        ctx.logger.warn("Failed to fetch todo status for housekeeping entry", {
            error: error instanceof Error ? error.message : String(error),
        })
        return undefined
    }
}

function historicalBlock(block: CompressionBlock): CompressionBlock {
    const clone = structuredClone(block)
    delete clone.pendingEditBuffer
    delete clone.pendingExpandedMessageIds
    return clone
}

export async function enterHousekeeping(
    ctx: SharedOperationContext,
    toolContext: ToolExecutionContext,
    fetchTodos: (sessionID: string, messages: WithParts[]) => Promise<unknown[] | undefined>,
): Promise<string> {
    return withSessionCoordinator(ctx.state, async () => {
        const messages = await ctx.refreshSession(toolContext.sessionID)
        const callId = callIdentity(toolContext)
        const previous = historyEntry(ctx.state, toolContext.messageID, callId)
        if (
            previous?.sessionId === toolContext.sessionID &&
            previous.entryMessageId === toolContext.messageID
        )
            return previous.entryGuidance ?? "Housekeeping entry already completed."
        if (ctx.state.housekeeping) {
            const activeEpisode = activeHousekeepingEpisode(ctx.state)
            if (activeEpisode.entryCallId === callId) {
                return (
                    activeEpisode.entryGuidance ??
                    "Housekeeping is active. Complete all intended memo, compression, and summary work across every affected block before calling leave_housekeeping once for the whole maintenance pass."
                )
            }
            throw new Error("Housekeeping is already active; recursive entry is not allowed.")
        }
        if (ctx.state.isSubAgent && !ctx.config.experimental.allowSubAgents) {
            throw new Error("Housekeeping is unavailable in this subagent session.")
        }
        if (ctx.config.compress.permission === "deny") {
            throw new Error("Compression permission is denied.")
        }

        assertWorkSinceLastLeave(ctx.state, messages, toolContext)
        const todos = await fetchTodos(toolContext.sessionID, messages)

        const historyEntries = ctx.state.housekeepingHistory.map(housekeepingHistoryEntry)
        const priorWork = projectHousekeepingHistory(messages, historyEntries)
        const sourceMessageIds = captureEligibleSourceMessages(
            messages,
            toolContext.messageID,
            callId ?? "",
            historyEntries,
        )
        const eligibleBeforeEntry = projectEligibleSourceMessages(priorWork, {
            sourceMessageIds,
        })
        const candidateState = structuredClone(ctx.state)
        const guidance = buildEntryGuidance(
            candidateState,
            eligibleBeforeEntry,
            ctx.prompts.getRuntimePrompts().housekeepingGuidance,
            ctx.config,
        )
        const entryMessage = messages.find((message) => message.info.id === toolContext.messageID)
        const repository = ctx.housekeepingRepository ?? createHousekeepingRepository()
        const episodeId = `${toolContext.sessionID}:${toolContext.messageID}:${callId ?? ""}`
        const entry: HousekeepingEntry = {
            episodeId,
            memo: structuredClone(candidateState.memo),
            blocks: [...candidateState.prune.messages.blocksById.values()].map(historicalBlock),
        }
        const entryRef = await repository.persistEntry(toolContext.sessionID, entry)
        const staging: HousekeepingStaging = {
            entryEdits:
                todos === undefined
                    ? []
                    : [{ kind: "replace-todo-status", todos: structuredClone(todos) }],
            operations: [],
            compressionReport: { entries: [] },
        }
        const entryCheckpoint = await repository.persistCheckpoint(
            toolContext.sessionID,
            episodeId,
            entryRef,
            staging,
        )
        const reference = { episodeId, entry: entryRef, checkpoint: entryCheckpoint }
        const episode: HousekeepingEpisode = {
            id: episodeId,
            sessionId: toolContext.sessionID,
            entryMessageId: toolContext.messageID,
            entryCallId: callId ?? "",
            entryCreatedAt: entryMessage?.info.time.created ?? 0,
            sourceMessageIds,
            baseRevision: candidateState.contentRevision,
            entryGuidance: guidance,
            reference,
            entryCheckpoint,
            operations: [],
        }
        const workspace = { reference, staging }
        candidateState.housekeeping = workspace
        candidateState.housekeepingHistory = [...candidateState.housekeepingHistory, episode]
        await saveSessionStateStrict(candidateState, ctx.logger)
        ctx.state.messageIds = candidateState.messageIds
        ctx.state.housekeeping = workspace
        ctx.state.housekeepingHistory = candidateState.housekeepingHistory
        ctx.state.revision = candidateState.revision
        return guidance
    })
}

export function createEnterHousekeepingTool(ctx: ToolContext): ReturnType<typeof tool> {
    return tool({
        description: ENTER_HOUSEKEEPING_DESCRIPTION,
        args: {},
        async execute(_args, untypedToolContext) {
            const toolContext = untypedToolContext as ToolExecutionContext
            return enterHousekeeping(
                {
                    ...ctx,
                    refreshSession: (sessionID) => prepareToolSession(ctx, sessionID),
                },
                toolContext,
                (sessionID) => fetchTodoItems(ctx, sessionID),
            )
        },
    })
}

function buildCommitReceipt(entry: HousekeepingEntry, candidate: SessionState): string {
    const previousBlocks = new Map(
        entry.blocks.map((block) => [block.blockId, historicalBlock(block)]),
    )
    const changed = [...candidate.prune.messages.blocksById.values()]
        .filter((block) => {
            const before = previousBlocks.get(block.blockId)
            return !before || JSON.stringify(before) !== JSON.stringify(historicalBlock(block))
        })
        .sort((left, right) => left.blockId - right.blockId)
    const affected = changed.length
        ? changed.map((block) => `b${block.blockId} v${block.activeVersionIndex}`).join(", ")
        : "no blocks"
    const memo =
        JSON.stringify(candidate.memo) === JSON.stringify(entry.memo)
            ? "unchanged"
            : candidate.memo
              ? "updated"
              : "cleared"
    return `Housekeeping complete: committed ${affected}; memo ${memo}.\n\nHousekeeping messages, including tool calls and results, are omitted from the model’s context. Missing tool-call history does not indicate that no compression occurred or that compression happened automatically.`
}

export async function leaveHousekeeping(
    ctx: SharedOperationContext,
    toolContext: ToolExecutionContext,
    args: { force?: boolean },
    finalize: (sessionID: string, compressionReport: CompressionReport) => Promise<void>,
): Promise<string> {
    return withSessionCoordinator(ctx.state, async () => {
        await ctx.refreshSession(toolContext.sessionID)
        const callId = callIdentity(toolContext)
        const existingReceipt = callId
            ? ctx.state.housekeepingHistory.find(
                  (episode) =>
                      episode.sessionId === toolContext.sessionID &&
                      episode.completed?.leaveCallId === callId &&
                      episode.completed.leaveMessageId === toolContext.messageID,
              )?.completed?.receipt
            : undefined
        if (existingReceipt) return existingReceipt
        const workspace = ctx.state.housekeeping
        if (!workspace) {
            throw new Error("Already not in housekeeping transaction; continue the work.")
        }
        const episode = activeHousekeepingEpisode(ctx.state)
        if (ctx.state.contentRevision !== episode.baseRevision) {
            throw new Error(
                "Committed context changed during housekeeping. Re-enter housekeeping from the current session state before committing.",
            )
        }
        const hasQualifyingWork = workspace.staging.operations.some((operation) =>
            LEAVE_QUALIFYING_OPERATIONS.has(operation.tool),
        )
        if (!hasQualifyingWork && args.force !== true) {
            throw new Error(
                "You must finish the compression plan before leaving. If a listed range is not safe as a whole, divide it and compress the safely closed contiguous sub-range; do not abandon compression because the full range is unsuitable. Don't use force=true to leave forcibly unless compression was not planned or no safely closed sub-range can be compressed.",
            )
        }
        const repository = ctx.housekeepingRepository ?? createHousekeepingRepository()
        const compressionReport = structuredClone(workspace.staging.compressionReport)
        await persistHousekeepingCommit({
            state: ctx.state,
            sessionId: toolContext.sessionID,
            workspace,
            baseRevision: episode.baseRevision,
            repository,
            persistSession: async (candidate, application) => {
                const entry = await repository.readEntry(
                    toolContext.sessionID,
                    workspace.reference.episodeId,
                    workspace.reference.entry,
                )
                const receipt = buildCommitReceipt(entry, candidate)
                const index = candidate.housekeepingHistory.findIndex(
                    (item) => item.id === episode.id,
                )
                if (index < 0)
                    throw new Error("Active housekeeping workspace has no matching episode.")
                const completedEpisode = candidate.housekeepingHistory[index]!
                completedEpisode.reference = structuredClone(workspace.reference)
                delete completedEpisode.reverted
                completedEpisode.completed = {
                    leaveMessageId: toolContext.messageID,
                    leaveCallId: callId ?? "",
                    receipt,
                    commitRevision: candidate.revision + 1,
                    application,
                }
                candidate.housekeeping = null
                await saveSessionStateStrict(candidate, ctx.logger)
                Object.assign(ctx.state, candidate)
            },
        })

        if (compressionReport.entries.length) {
            try {
                await finalize(toolContext.sessionID, compressionReport)
            } catch (error) {
                ctx.logger.warn("Housekeeping committed, but its notification failed", {
                    error: error instanceof Error ? error.message : String(error),
                })
            }
        }
        const receipt = ctx.state.housekeepingHistory.find((item) => item.id === episode.id)
            ?.completed?.receipt
        if (receipt === undefined)
            throw new Error("Housekeeping completion is missing its saved receipt.")
        return receipt
    })
}

export function createLeaveHousekeepingTool(ctx: ToolContext): ReturnType<typeof tool> {
    return tool({
        description: LEAVE_HOUSEKEEPING_DESCRIPTION,
        args: { force: tool.schema.boolean().optional() },
        async execute(args, untypedToolContext) {
            const toolContext = untypedToolContext as ToolExecutionContext
            return leaveHousekeeping(
                {
                    ...ctx,
                    refreshSession: (sessionID) => prepareToolSession(ctx, sessionID),
                },
                toolContext,
                args,
                async (sessionID, compressionReport) => {
                    const messages = await loadSessionMessages(ctx, sessionID)
                    await finalizeSession(
                        ctx,
                        toolContext as unknown as Parameters<typeof finalizeSession>[1],
                        messages,
                        compressionReport.entries,
                        compressionReport.topic,
                    )
                },
            )
        },
    })
}
