/**
 * State persistence module for DCP plugin.
 * Persists pruned tool IDs across sessions so they survive OpenCode restarts.
 * Storage location: ~/.local/share/opencode/storage/plugin/dcp/{sessionId}.json
 */

import * as fs from "fs/promises"
import { randomUUID } from "crypto"
import { existsSync } from "fs"
import { join } from "path"
import type {
    CompressionBlock,
    PrunedMessageEntry,
    SessionState,
    SessionStats,
    SkillContext,
} from "./types"
import type { SubagentExecution } from "../subagents/protection"
import type { Logger } from "../logger"
import { STORAGE_DIR, getSessionFilePath } from "../paths"
import { serializePruneMessagesState } from "./utils"
import { withSessionCoordinator } from "../housekeeping/coordinator"
import type { HousekeepingWorkspace } from "../housekeeping/acceptance"
import type {
    HousekeepingApplicationRef,
    HousekeepingCheckpointRef,
    HousekeepingEntryRef,
    HousekeepingEpisodeRef,
    HousekeepingRepository,
} from "../housekeeping/repository"
import { createHousekeepingRepository } from "../housekeeping/repository"
import type { HousekeepingEpisode, HousekeepingOperationCheckpoint } from "../housekeeping/episodes"
import type { Memo } from "../memo"
import { decodePersistedMemo, isRecord } from "./housekeeping-draft-codec"
import { isHousekeepingRefId } from "./housekeeping-draft-store"

/** Prune state as stored on disk */
export interface PersistedPruneMessagesState {
    byMessageId: Record<string, PrunedMessageEntry>
    blocksById: Record<string, CompressionBlock>
    activeBlockIds: number[]
    activeByAnchorMessageId: Record<string, number>
    nextBlockId: number
    nextRunId: number
    lastSeenUserMessageId?: string
    activeMessageIds?: string[]
}

export interface PersistedPrune {
    tools?: Record<string, number>
    messages?: PersistedPruneMessagesState
}

export interface PersistedNudges {
    contextLimitAnchors: string[]
    turnNudgeAnchors?: string[]
    iterationNudgeAnchors?: string[]
}

export interface PersistedMessageIds {
    byRawId: Record<string, string>
    nextRef: number
}

export interface PersistedSessionState {
    sessionName?: string
    prune: PersistedPrune
    nudges: PersistedNudges
    stats: SessionStats
    protectedRefs?: string[]
    loadedSkills?: SkillContext[]
    observedSkillAttachments?: string[]
    protectedSkills?: SkillContext[]
    subagentExecutions?: SubagentExecution[]
    memo?: string | Memo | null
    messageIds?: PersistedMessageIds
    autotoggle?: boolean
    revision?: number
    contentRevision?: number
    lastUpdated: string
    housekeeping?: Record<string, unknown> | null
    housekeepingHistory?: Array<Record<string, unknown>>
}

type LoadedSessionState = Omit<PersistedSessionState, "memo"> & { memo?: Memo | null }

const writeQueues = new Map<string, Promise<void>>()
const persistedRevisions = new Map<string, number>()

export class HousekeepingMetadataError extends Error {}

function invalidMetadata(detail: string): never {
    throw new HousekeepingMetadataError(`Invalid housekeeping metadata: ${detail}`)
}

function serializeEntryRef(reference: HousekeepingEntryRef): Record<string, unknown> {
    return { kind: reference.kind, id: reference.id }
}

function serializeCheckpointRef(reference: HousekeepingCheckpointRef): Record<string, unknown> {
    return { kind: reference.kind, id: reference.id }
}

function serializeApplicationRef(reference: HousekeepingApplicationRef): Record<string, unknown> {
    return { kind: reference.kind, id: reference.id }
}

function serializeEpisodeReference(reference: HousekeepingEpisodeRef): Record<string, unknown> {
    return {
        episodeId: reference.episodeId,
        entry: serializeEntryRef(reference.entry),
        checkpoint: serializeCheckpointRef(reference.checkpoint),
    }
}

export function serializeHousekeepingWorkspace(
    workspace: HousekeepingWorkspace,
): Record<string, unknown> {
    return serializeEpisodeReference(workspace.reference)
}

export function serializeHousekeepingEpisode(
    episode: HousekeepingEpisode,
): Record<string, unknown> {
    return {
        id: episode.id,
        sessionId: episode.sessionId,
        entryMessageId: episode.entryMessageId,
        entryCallId: episode.entryCallId,
        entryCreatedAt: episode.entryCreatedAt,
        sourceMessageIds: [...episode.sourceMessageIds],
        baseRevision: episode.baseRevision,
        ...(episode.entryGuidance !== undefined ? { entryGuidance: episode.entryGuidance } : {}),
        reference: serializeEpisodeReference(episode.reference),
        entryCheckpoint: serializeCheckpointRef(episode.entryCheckpoint),
        operations: episode.operations.map((operation) => ({
            messageId: operation.messageId,
            callId: operation.callId,
            tool: operation.tool,
            checkpoint: serializeCheckpointRef(operation.checkpoint),
        })),
        ...(episode.reverted ? { reverted: true } : {}),
        ...(episode.completed
            ? {
                  completed: {
                      leaveMessageId: episode.completed.leaveMessageId,
                      leaveCallId: episode.completed.leaveCallId,
                      receipt: episode.completed.receipt,
                      commitRevision: episode.completed.commitRevision,
                      application: serializeApplicationRef(episode.completed.application),
                  },
              }
            : {}),
    }
}

function restoreEntryRef(value: unknown, label: string): HousekeepingEntryRef {
    if (!isRecord(value) || value.kind !== "entry" || !isHousekeepingRefId(value.id))
        invalidMetadata(`${label} is not a valid entry reference.`)
    return { kind: "entry", id: value.id }
}

function restoreCheckpointRef(value: unknown, label: string): HousekeepingCheckpointRef {
    if (!isRecord(value) || value.kind !== "checkpoint" || !isHousekeepingRefId(value.id))
        invalidMetadata(`${label} is not a valid checkpoint reference.`)
    return { kind: "checkpoint", id: value.id }
}

function restoreApplicationRef(value: unknown, label: string): HousekeepingApplicationRef {
    if (!isRecord(value) || value.kind !== "application" || !isHousekeepingRefId(value.id))
        invalidMetadata(`${label} is not a valid application reference.`)
    return { kind: "application", id: value.id }
}

function restoreEpisodeReference(value: unknown, label: string): HousekeepingEpisodeRef {
    if (!isRecord(value)) invalidMetadata(`${label} is not an object.`)
    if (typeof value.episodeId !== "string" || value.episodeId.length === 0)
        invalidMetadata(`${label} episodeId is missing.`)
    return {
        episodeId: value.episodeId,
        entry: restoreEntryRef(value.entry, `${label}.entry`),
        checkpoint: restoreCheckpointRef(value.checkpoint, `${label}.checkpoint`),
    }
}

function restoreOperationCheckpoint(
    value: unknown,
    label: string,
): HousekeepingOperationCheckpoint {
    if (
        !isRecord(value) ||
        typeof value.messageId !== "string" ||
        typeof value.callId !== "string" ||
        typeof value.tool !== "string"
    )
        invalidMetadata(`${label} operation checkpoint is malformed.`)
    return {
        messageId: value.messageId,
        callId: value.callId,
        tool: value.tool,
        checkpoint: restoreCheckpointRef(value.checkpoint, `${label}.checkpoint`),
    }
}

function restoreHousekeepingEpisode(value: unknown, label: string): HousekeepingEpisode {
    if (!isRecord(value)) invalidMetadata(`${label} is not an object.`)
    if (
        typeof value.id !== "string" ||
        typeof value.sessionId !== "string" ||
        typeof value.entryMessageId !== "string" ||
        typeof value.entryCallId !== "string"
    )
        invalidMetadata(`${label} identity fields are incomplete.`)
    if (typeof value.entryCreatedAt !== "number")
        invalidMetadata(`${label}.entryCreatedAt is not a number.`)
    if (
        !Array.isArray(value.sourceMessageIds) ||
        !value.sourceMessageIds.every((messageId) => typeof messageId === "string")
    )
        invalidMetadata(`${label}.sourceMessageIds is malformed.`)
    if (typeof value.baseRevision !== "number")
        invalidMetadata(`${label}.baseRevision is not a number.`)
    if (value.entryGuidance !== undefined && typeof value.entryGuidance !== "string")
        invalidMetadata(`${label}.entryGuidance is not a string.`)
    if (
        !Array.isArray(value.operations) ||
        !value.operations.every((operation) => isRecord(operation))
    )
        invalidMetadata(`${label}.operations is malformed.`)
    const operations = value.operations.map((operation, index) =>
        restoreOperationCheckpoint(operation, `${label}.operations[${index}]`),
    )
    let completed: HousekeepingEpisode["completed"]
    if (value.completed !== undefined && value.completed !== null) {
        if (
            !isRecord(value.completed) ||
            typeof value.completed.leaveMessageId !== "string" ||
            typeof value.completed.leaveCallId !== "string" ||
            typeof value.completed.receipt !== "string" ||
            typeof value.completed.commitRevision !== "number"
        )
            invalidMetadata(`${label}.completed is malformed.`)
        completed = {
            leaveMessageId: value.completed.leaveMessageId,
            leaveCallId: value.completed.leaveCallId,
            receipt: value.completed.receipt,
            commitRevision: value.completed.commitRevision,
            application: restoreApplicationRef(
                value.completed.application,
                `${label}.completed.application`,
            ),
        }
    }
    return {
        id: value.id,
        sessionId: value.sessionId,
        entryMessageId: value.entryMessageId,
        entryCallId: value.entryCallId,
        entryCreatedAt: value.entryCreatedAt,
        sourceMessageIds: [...value.sourceMessageIds],
        baseRevision: value.baseRevision,
        ...(value.entryGuidance !== undefined ? { entryGuidance: value.entryGuidance } : {}),
        reference: restoreEpisodeReference(value.reference, `${label}.reference`),
        entryCheckpoint: restoreCheckpointRef(value.entryCheckpoint, `${label}.entryCheckpoint`),
        operations,
        ...(value.reverted === true ? { reverted: true } : {}),
        ...(completed ? { completed } : {}),
    }
}

export function restoreHousekeepingEpisodes(value: unknown): HousekeepingEpisode[] {
    if (value === undefined) return []
    if (!Array.isArray(value)) invalidMetadata("housekeepingHistory is not an array.")
    return value.map((entry, index) =>
        restoreHousekeepingEpisode(entry, `housekeepingHistory[${index}]`),
    )
}

export async function restoreHousekeepingWorkspace(
    value: unknown,
    sessionId: string,
    repository: HousekeepingRepository = createHousekeepingRepository(),
): Promise<HousekeepingWorkspace | null> {
    if (value === undefined || value === null) return null
    const reference = restoreEpisodeReference(value, "housekeeping")
    try {
        const staging = await repository.readCheckpoint(sessionId, reference)
        return { reference, staging }
    } catch (error) {
        throw new HousekeepingMetadataError(
            `Unable to restore housekeeping checkpoint ${reference.checkpoint.id}.`,
            { cause: error },
        )
    }
}

const SUBAGENT_STATUSES = new Set(["running", "completed", "canceled", "failed"])

function invalidSubagent(detail: string): never {
    throw new Error(detail)
}

export function decodeSubagentExecutions(
    value: unknown,
    label = "subagentExecutions",
): SubagentExecution[] {
    if (value === undefined) return []
    if (!Array.isArray(value)) invalidSubagent(`${label} is not an array.`)
    return value.map((raw, index) => {
        if (!isRecord(raw)) invalidSubagent(`${label}[${index}] is not an object.`)
        if (typeof raw.callingMessageId !== "string")
            invalidSubagent(`${label}[${index}].callingMessageId is not a string.`)
        if (typeof raw.callId !== "string")
            invalidSubagent(`${label}[${index}].callId is not a string.`)
        if (typeof raw.sessionId !== "string")
            invalidSubagent(`${label}[${index}].sessionId is not a string.`)
        if (typeof raw.status !== "string" || !SUBAGENT_STATUSES.has(raw.status))
            invalidSubagent(`${label}[${index}].status is not a subagent status.`)
        if (typeof raw.title !== "string")
            invalidSubagent(`${label}[${index}].title is not a string.`)
        if (!Array.isArray(raw.steeringMessages))
            invalidSubagent(`${label}[${index}].steeringMessages is not an array.`)
        const steeringMessages = raw.steeringMessages.map((message, messageIndex) => {
            if (!isRecord(message))
                invalidSubagent(
                    `${label}[${index}].steeringMessages[${messageIndex}] is not an object.`,
                )
            if (typeof message.messageId !== "string")
                invalidSubagent(
                    `${label}[${index}].steeringMessages[${messageIndex}].messageId is not a string.`,
                )
            if (typeof message.callId !== "string")
                invalidSubagent(
                    `${label}[${index}].steeringMessages[${messageIndex}].callId is not a string.`,
                )
            return { messageId: message.messageId, callId: message.callId }
        })
        if (raw.terminationMessageId !== undefined && typeof raw.terminationMessageId !== "string")
            invalidSubagent(`${label}[${index}].terminationMessageId is not a string.`)
        if (raw.report !== undefined && typeof raw.report !== "string")
            invalidSubagent(`${label}[${index}].report is not a string.`)
        return {
            callingMessageId: raw.callingMessageId,
            callId: raw.callId,
            sessionId: raw.sessionId,
            status: raw.status as SubagentExecution["status"],
            title: raw.title,
            steeringMessages,
            ...(raw.terminationMessageId !== undefined
                ? { terminationMessageId: raw.terminationMessageId }
                : {}),
            ...(raw.report !== undefined ? { report: raw.report } : {}),
        }
    })
}

async function ensureStorageDir(): Promise<void> {
    if (!existsSync(STORAGE_DIR)) {
        await fs.mkdir(STORAGE_DIR, { recursive: true })
    }
}

async function writePersistedSessionState(
    sessionId: string,
    state: PersistedSessionState,
    logger: Logger,
    strict = false,
): Promise<void> {
    const previous = writeQueues.get(sessionId) ?? Promise.resolve()
    const write = previous
        .catch(() => undefined)
        .then(async () => {
            const lastRevision = persistedRevisions.get(sessionId) ?? -1
            if (state.revision !== undefined && state.revision < lastRevision) {
                if (strict)
                    throw new Error(
                        `Refusing stale session-state revision ${state.revision}; revision ${lastRevision} is already persisted.`,
                    )
                return
            }
            await ensureStorageDir()
            const filePath = getSessionFilePath(sessionId)
            const temporaryPath = `${filePath}.${randomUUID()}.tmp`
            try {
                await fs.writeFile(temporaryPath, JSON.stringify(state, null, 2), "utf-8")
                await fs.rename(temporaryPath, filePath)
            } catch (error) {
                await fs.rm(temporaryPath, { force: true })
                throw error
            }
            if (state.revision !== undefined) persistedRevisions.set(sessionId, state.revision)
            logger.info("Saved session state atomically", {
                sessionId,
                totalTokensSaved: state.stats.totalPruneTokens,
            })
        })
    writeQueues.set(sessionId, write)
    try {
        await write
    } finally {
        if (writeQueues.get(sessionId) === write) writeQueues.delete(sessionId)
    }
}

export async function saveSessionState(
    sessionState: SessionState,
    logger: Logger,
    sessionName?: string,
): Promise<void> {
    return withSessionCoordinator(sessionState, async () => {
        try {
            if (!sessionState.sessionId) {
                return
            }

            sessionState.revision++
            if (!sessionState.housekeeping) sessionState.contentRevision++

            const state: PersistedSessionState = {
                sessionName: sessionName,
                prune: {
                    tools: Object.fromEntries(sessionState.prune.tools),
                    messages: serializePruneMessagesState(sessionState.prune.messages),
                },
                nudges: {
                    contextLimitAnchors: Array.from(sessionState.nudges.contextLimitAnchors),
                    turnNudgeAnchors: Array.from(sessionState.nudges.turnNudgeAnchors),
                    iterationNudgeAnchors: Array.from(sessionState.nudges.iterationNudgeAnchors),
                },
                protectedRefs: Array.from(sessionState.protectedRefs),
                loadedSkills: structuredClone(sessionState.loadedSkills),
                observedSkillAttachments: [...sessionState.observedSkillAttachments],
                protectedSkills: structuredClone(sessionState.protectedSkills),
                subagentExecutions: structuredClone(sessionState.subagentExecutions),
                memo: sessionState.memo,
                autotoggle: sessionState.autotoggle,
                revision: sessionState.revision,
                contentRevision: sessionState.contentRevision,
                messageIds: {
                    byRawId: Object.fromEntries(sessionState.messageIds.byRawId),
                    nextRef: sessionState.messageIds.nextRef,
                },
                stats: sessionState.stats,
                lastUpdated: new Date().toISOString(),
                housekeeping: sessionState.housekeeping
                    ? serializeHousekeepingWorkspace(sessionState.housekeeping)
                    : null,
                housekeepingHistory: sessionState.housekeepingHistory.map(
                    serializeHousekeepingEpisode,
                ),
            }

            await writePersistedSessionState(sessionState.sessionId, state, logger)
        } catch (error: any) {
            logger.error("Failed to save session state", {
                sessionId: sessionState.sessionId,
                error: error?.message,
            })
        }
    })
}

export async function saveSessionStateStrict(
    sessionState: SessionState,
    logger: Logger,
    sessionName?: string,
): Promise<void> {
    return withSessionCoordinator(sessionState, async () => {
        if (!sessionState.sessionId) return
        sessionState.revision =
            Math.max(sessionState.revision, persistedRevisions.get(sessionState.sessionId) ?? -1) +
            1
        const state: PersistedSessionState = {
            sessionName,
            prune: {
                tools: Object.fromEntries(sessionState.prune.tools),
                messages: serializePruneMessagesState(sessionState.prune.messages),
            },
            nudges: {
                contextLimitAnchors: Array.from(sessionState.nudges.contextLimitAnchors),
                turnNudgeAnchors: Array.from(sessionState.nudges.turnNudgeAnchors),
                iterationNudgeAnchors: Array.from(sessionState.nudges.iterationNudgeAnchors),
            },
            protectedRefs: Array.from(sessionState.protectedRefs),
            loadedSkills: structuredClone(sessionState.loadedSkills),
            observedSkillAttachments: [...sessionState.observedSkillAttachments],
            protectedSkills: structuredClone(sessionState.protectedSkills),
            subagentExecutions: structuredClone(sessionState.subagentExecutions),
            memo: sessionState.memo,
            autotoggle: sessionState.autotoggle,
            revision: sessionState.revision,
            contentRevision: sessionState.contentRevision,
            messageIds: {
                byRawId: Object.fromEntries(sessionState.messageIds.byRawId),
                nextRef: sessionState.messageIds.nextRef,
            },
            stats: structuredClone(sessionState.stats),
            lastUpdated: new Date().toISOString(),
            housekeeping: sessionState.housekeeping
                ? serializeHousekeepingWorkspace(sessionState.housekeeping)
                : null,
            housekeepingHistory: sessionState.housekeepingHistory.map(serializeHousekeepingEpisode),
        }
        await writePersistedSessionState(sessionState.sessionId, state, logger, true)
    })
}

export async function loadSessionState(
    sessionId: string,
    logger: Logger,
): Promise<LoadedSessionState | null> {
    try {
        const filePath = getSessionFilePath(sessionId)

        if (!existsSync(filePath)) {
            return null
        }

        const content = await fs.readFile(filePath, "utf-8")
        const state = JSON.parse(content) as PersistedSessionState

        const hasPruneTools = state?.prune?.tools && typeof state.prune.tools === "object"
        const hasPruneMessages = state?.prune?.messages && typeof state.prune.messages === "object"
        const hasNudgeFormat = state?.nudges && typeof state.nudges === "object"
        if (
            !state ||
            !state.prune ||
            !hasPruneTools ||
            !hasPruneMessages ||
            !state.stats ||
            !hasNudgeFormat
        ) {
            logger.warn("Invalid session state file, ignoring", {
                sessionId: sessionId,
            })
            return null
        }

        const memo = decodePersistedMemo(state.memo)
        state.memo = memo
        const loadedState: LoadedSessionState = Object.assign(state, { memo })

        const rawContextLimitAnchors = Array.isArray(state.nudges.contextLimitAnchors)
            ? state.nudges.contextLimitAnchors
            : []
        const validAnchors = rawContextLimitAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedAnchors = [...new Set(validAnchors)]
        if (validAnchors.length !== rawContextLimitAnchors.length) {
            logger.warn("Filtered out malformed contextLimitAnchors entries", {
                sessionId: sessionId,
                original: rawContextLimitAnchors.length,
                valid: validAnchors.length,
            })
        }
        state.nudges.contextLimitAnchors = dedupedAnchors

        const rawTurnNudgeAnchors = Array.isArray(state.nudges.turnNudgeAnchors)
            ? state.nudges.turnNudgeAnchors
            : []
        const validSoftAnchors = rawTurnNudgeAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedSoftAnchors = [...new Set(validSoftAnchors)]
        if (validSoftAnchors.length !== rawTurnNudgeAnchors.length) {
            logger.warn("Filtered out malformed turnNudgeAnchors entries", {
                sessionId: sessionId,
                original: rawTurnNudgeAnchors.length,
                valid: validSoftAnchors.length,
            })
        }
        state.nudges.turnNudgeAnchors = dedupedSoftAnchors

        const rawIterationNudgeAnchors = Array.isArray(state.nudges.iterationNudgeAnchors)
            ? state.nudges.iterationNudgeAnchors
            : []
        const validIterationAnchors = rawIterationNudgeAnchors.filter(
            (entry): entry is string => typeof entry === "string",
        )
        const dedupedIterationAnchors = [...new Set(validIterationAnchors)]
        if (validIterationAnchors.length !== rawIterationNudgeAnchors.length) {
            logger.warn("Filtered out malformed iterationNudgeAnchors entries", {
                sessionId: sessionId,
                original: rawIterationNudgeAnchors.length,
                valid: validIterationAnchors.length,
            })
        }
        state.nudges.iterationNudgeAnchors = dedupedIterationAnchors

        logger.info("Loaded session state from disk", {
            sessionId: sessionId,
        })

        return loadedState
    } catch (error: any) {
        logger.warn("Failed to load session state", {
            sessionId: sessionId,
            error: error?.message,
        })
        return null
    }
}

export interface AggregatedStats {
    totalTokens: number
    totalTools: number
    totalMessages: number
    sessionCount: number
}

export async function loadAllSessionStats(logger: Logger): Promise<AggregatedStats> {
    const result: AggregatedStats = {
        totalTokens: 0,
        totalTools: 0,
        totalMessages: 0,
        sessionCount: 0,
    }

    try {
        if (!existsSync(STORAGE_DIR)) {
            return result
        }

        const files = await fs.readdir(STORAGE_DIR)
        const jsonFiles = files.filter((f) => f.endsWith(".json"))

        for (const file of jsonFiles) {
            try {
                const filePath = join(STORAGE_DIR, file)
                const content = await fs.readFile(filePath, "utf-8")
                const state = JSON.parse(content) as PersistedSessionState

                if (state?.stats?.totalPruneTokens && state?.prune) {
                    result.totalTokens += state.stats.totalPruneTokens
                    result.totalTools += state.prune.tools
                        ? Object.keys(state.prune.tools).length
                        : 0
                    result.totalMessages += state.prune.messages?.byMessageId
                        ? Object.keys(state.prune.messages.byMessageId).length
                        : 0
                    result.sessionCount++
                }
            } catch {
                // Skip invalid files
            }
        }

        logger.debug("Loaded all-time stats", result)
    } catch (error: any) {
        logger.warn("Failed to load all-time stats", { error: error?.message })
    }

    return result
}
