import type { SessionState, WithParts } from "../state"
import { assignMessageRefs } from "../message-ids"
import { findUncoveredRanges, formatUncoveredRanges } from "../messages/uncovered"
import type { ToolContext } from "../compress/types"
import type { Logger } from "../logger"
import { saveSessionStateStrict } from "../state/persistence"
import type { SharedOperationContext, ToolExecutionContext } from "./types"
import { withSessionCoordinator } from "./coordinator"
import { initializeSessionState } from "../state"
import { findLastCompactionTimestamp, isSubAgentSession, resetOnCompaction } from "../state/utils"
import {
    type HousekeepingAcceptance,
    type HousekeepingWorkspace,
    acceptHousekeepingOperation,
} from "./acceptance"
import {
    createHousekeepingRepository,
    type HousekeepingEntry,
    type HousekeepingRepository,
} from "./repository"
import type { HousekeepingStaging } from "./staging"
import { type HousekeepingEpisode, reconcileHousekeepingEpisodes } from "./episodes"
import { buildPriorityMap } from "../messages/priority"
import {
    buildCompressedBlockGuidance,
    renderMessagePriorityGuidance,
} from "../prompts/extensions/nudge"

export function activeHousekeepingEpisode(state: SessionState): HousekeepingEpisode {
    const workspace = state.housekeeping
    if (!workspace)
        throw new Error("Call enter_housekeeping before making context-maintenance edits.")
    const episode = state.housekeepingHistory.find(
        (entry) => entry.id === workspace.reference.episodeId,
    )
    if (!episode)
        throw new Error("Active housekeeping workspace has no matching episode.")
    return episode
}

async function savedCompletedOperationResult(
    state: SessionState,
    repository: HousekeepingRepository,
    sessionId: string,
    messageId: string,
    callId: string,
): Promise<string | undefined> {
    for (const episode of state.housekeepingHistory) {
        if (!episode.completed) continue
        if (
            !episode.operations.some(
                (operation) => operation.messageId === messageId && operation.callId === callId,
            )
        )
            continue
        const result = await repository.readSavedOperationResult(
            sessionId,
            episode.reference,
            messageId,
            callId,
        )
        if (result !== undefined) return result
    }
    return undefined
}

async function acceptPreparedMutation(
    state: SessionState,
    logger: Logger,
    sessionId: string,
    workspace: HousekeepingWorkspace,
    repository: HousekeepingRepository,
    identity: { messageId: string; callId: string; tool: string; input: unknown },
    prepare: (staging: HousekeepingStaging) => Promise<HousekeepingAcceptance>,
): Promise<string> {
    return acceptHousekeepingOperation(
        {
            sessionId,
            workspace,
            repository,
            persistWorkspace: async (candidate) => {
                const candidateRoot = structuredClone(state)
                candidateRoot.housekeeping = structuredClone(candidate)
                const index = candidateRoot.housekeepingHistory.findIndex(
                    (entry) => entry.id === candidate.reference.episodeId,
                )
                if (index < 0)
                    throw new Error("Active housekeeping workspace has no matching episode.")
                const episode = candidateRoot.housekeepingHistory[index]!
                episode.reference = structuredClone(candidate.reference)
                episode.operations = [
                    ...episode.operations,
                    {
                        messageId: identity.messageId,
                        callId: identity.callId,
                        tool: identity.tool,
                        checkpoint: structuredClone(candidate.reference.checkpoint),
                    },
                ]
                await saveSessionStateStrict(candidateRoot, logger)
                state.housekeeping = candidateRoot.housekeeping
                state.housekeepingHistory = candidateRoot.housekeepingHistory
                state.revision = candidateRoot.revision
            },
        },
        identity,
        prepare,
    )
}

export async function runSharedHousekeepingMutation<C extends SharedOperationContext>(
    ctx: C,
    toolContext: ToolExecutionContext,
    toolName: string,
    input: unknown,
    operation: (
        operationContext: C,
        entry: HousekeepingEntry,
        staging: HousekeepingStaging,
    ) => Promise<HousekeepingAcceptance>,
): Promise<string> {
    return withSessionCoordinator(ctx.state, async () => {
        await ctx.refreshSession(toolContext.sessionID)
        const repository = ctx.housekeepingRepository ?? createHousekeepingRepository()
        const callId = toolContext.callID
        if (!callId) throw new Error("Housekeeping mutation requires a tool call identity.")
        const saved = await savedCompletedOperationResult(
            ctx.state,
            repository,
            toolContext.sessionID,
            toolContext.messageID,
            callId,
        )
        if (saved !== undefined) return saved
        const workspace = ctx.state.housekeeping
        if (!workspace)
            throw new Error("Call enter_housekeeping before making context-maintenance edits.")
        return acceptPreparedMutation(
            ctx.state,
            ctx.logger,
            toolContext.sessionID,
            workspace,
            repository,
            { messageId: toolContext.messageID, callId, tool: toolName, input },
            async (staging) => {
                const entry = await repository.readEntry(
                    toolContext.sessionID,
                    workspace.reference.episodeId,
                    workspace.reference.entry,
                )
                return operation(ctx, entry, staging)
            },
        )
    })
}

export async function runHousekeepingMutation(
    ctx: ToolContext,
    toolContext: ToolExecutionContext,
    toolName: string,
    input: unknown,
    operation: (
        operationContext: ToolContext,
        entry: HousekeepingEntry,
        staging: HousekeepingStaging,
    ) => Promise<HousekeepingAcceptance>,
): Promise<string> {
    return runSharedHousekeepingMutation(
        {
            ...ctx,
            refreshSession: (sessionID) => loadAndReconcileSession(ctx, sessionID),
        },
        toolContext,
        toolName,
        input,
        (operationContext, entry, staging) => operation(operationContext, entry, staging),
    )
}

export async function loadAndReconcileSession(
    ctx: ToolContext,
    sessionID: string,
): Promise<WithParts[]> {
    const response = await ctx.client.session.messages({ path: { id: sessionID } })
    const messages = response.data as WithParts[]
    return reconcileSessionHistory(ctx, sessionID, messages, () =>
        isSubAgentSession(ctx.client, sessionID),
    )
}

export async function reconcileSessionHistory(
    ctx: Pick<ToolContext, "state" | "logger" | "config" | "housekeepingRepository">,
    sessionID: string,
    messages: WithParts[],
    resolveSubAgent: () => Promise<boolean>,
): Promise<WithParts[]> {
    await initializeSessionState(
        resolveSubAgent,
        ctx.state,
        sessionID,
        ctx.logger,
        messages,
        ctx.config.manualMode.enabled,
    )
    const compaction = findLastCompactionTimestamp(messages)
    if (compaction > ctx.state.lastCompaction) {
        ctx.state.lastCompaction = compaction
        resetOnCompaction(ctx.state)
        await saveSessionStateStrict(ctx.state, ctx.logger)
    }
    const repository = ctx.housekeepingRepository ?? createHousekeepingRepository()
    const reconciliation = await reconcileHousekeepingEpisodes(
        ctx.state,
        ctx.state.housekeepingHistory,
        ctx.state.housekeeping,
        messages,
        repository,
    )
    if (reconciliation.changed) {
        const candidate = reconciliation.state
        candidate.housekeeping = reconciliation.workspace
        candidate.housekeepingHistory = reconciliation.history
        await saveSessionStateStrict(candidate, ctx.logger)
        Object.assign(ctx.state, candidate)
    }
    return messages
}

export async function runHousekeepingCommandMutation(
    state: SessionState,
    logger: Logger,
    label: string,
    input: unknown,
    messageId: string,
    prepare: (
        entry: HousekeepingEntry,
        staging: HousekeepingStaging,
    ) => Promise<HousekeepingAcceptance>,
): Promise<string> {
    return withSessionCoordinator(state, async () => {
        const episode = activeHousekeepingEpisode(state)
        const repository = createHousekeepingRepository()
        const callId = `command:${state.revision + 1}:${label}`
        const saved = await savedCompletedOperationResult(
            state,
            repository,
            episode.sessionId,
            messageId,
            callId,
        )
        if (saved !== undefined) return saved
        const workspace = state.housekeeping!
        return acceptPreparedMutation(
            state,
            logger,
            episode.sessionId,
            workspace,
            repository,
            { messageId, callId, tool: `command:${label}`, input },
            async (staging) => {
                const entry = await repository.readEntry(
                    episode.sessionId,
                    workspace.reference.episodeId,
                    workspace.reference.entry,
                )
                return prepare(entry, staging)
            },
        )
    })
}

function renderLoadedSkillsGuidance(state: SessionState): string {
    const names = state.loadedSkills.map((record) => record.name)
    const list = names.length > 0 ? `Loaded skills: ${names.join(", ")}.` : "Loaded skills: none."
    return `${list}\nUnload skills no longer needed.`
}

export function buildEntryGuidance(
    state: SessionState,
    messages: WithParts[],
    registeredGuidance = "",
    config?: ToolContext["config"],
): string {
    assignMessageRefs(state, messages)
    const ranges = findUncoveredRanges(state, messages)
    const rangeText = formatUncoveredRanges(ranges, state.prune.messages.blocksById)
    const sourceMessageIds = messages.map((message) => message.info.id)
    const priorityGuidance =
        config?.compress.mode === "message"
            ? renderMessagePriorityGuidance(
                  "High",
                  [...buildPriorityMap(config, state, messages).values()]
                      .filter(
                          (entry) =>
                              entry.priority === "high" && !state.protectedRefs.has(entry.ref),
                      )
                      .map((entry) => entry.ref),
              )
            : ""
    return [
        "HOUSEKEEPING ENTRY",
        registeredGuidance.trim(),
        buildCompressedBlockGuidance(state),
        renderLoadedSkillsGuidance(state),
        priorityGuidance,
        rangeText ||
            "No eligible uncovered ranges are available. Memo and summary maintenance can still be performed.",
        rangeText ? "These messages are already in your context; do not recall them." : "",
        `Eligible messages: ${sourceMessageIds.length}; estimated tokens: ${ranges.reduce((sum, range) => sum + range.tokenEstimate, 0)}.`,
        "Use compress, edit_memo, edit_summary, append_summary, rewrite_summary, toggle_summary_version, and expand_block to stage changes. Complete all intended memo, compression, and summary work across every affected block before calling leave_housekeeping once to publish the accumulated draft.",
    ]
        .filter(Boolean)
        .join("\n\n")
}
