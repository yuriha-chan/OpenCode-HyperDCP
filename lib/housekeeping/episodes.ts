import type { SessionState, WithParts } from "../state/types"
import type { HousekeepingWorkspace } from "./acceptance"
import type { HousekeepingHistoryEntry } from "./history"
import { restoreHousekeepingApplication } from "./application"
import type {
    HousekeepingApplicationRef,
    HousekeepingCheckpointRef,
    HousekeepingEpisodeRef,
    HousekeepingRepository,
} from "./repository"

export interface HousekeepingOperationCheckpoint {
    messageId: string
    callId: string
    tool: string
    checkpoint: HousekeepingCheckpointRef
}

export interface HousekeepingEpisode {
    id: string
    sessionId: string
    entryMessageId: string
    entryCallId: string
    entryCreatedAt: number
    sourceMessageIds: string[]
    baseRevision: number
    entryGuidance?: string
    reference: HousekeepingEpisodeRef
    entryCheckpoint: HousekeepingCheckpointRef
    operations: HousekeepingOperationCheckpoint[]
    reverted?: boolean
    completed?: {
        leaveMessageId: string
        leaveCallId: string
        receipt: string
        commitRevision: number
        application: HousekeepingApplicationRef
    }
}

export function housekeepingHistoryEntry(episode: HousekeepingEpisode): HousekeepingHistoryEntry {
    return {
        id: episode.id,
        sessionId: episode.sessionId,
        entryMessageId: episode.entryMessageId,
        entryCallId: episode.entryCallId,
        sourceMessageIds: [...episode.sourceMessageIds],
        operationRecords: episode.operations.map(({ messageId, callId, tool }) => ({
            messageId,
            callId,
            tool,
        })),
        ...(episode.completed
            ? {
                  completed: {
                      leaveMessageId: episode.completed.leaveMessageId,
                      leaveCallId: episode.completed.leaveCallId,
                      receipt: episode.completed.receipt,
                  },
              }
            : {}),
    }
}

export async function reconcileHousekeepingEpisodes(
    state: SessionState,
    history: readonly HousekeepingEpisode[],
    workspace: HousekeepingWorkspace | null,
    messages: readonly WithParts[],
    repository: HousekeepingRepository,
): Promise<{
    state: SessionState
    history: HousekeepingEpisode[]
    workspace: HousekeepingWorkspace | null
    changed: boolean
}> {
    const result = {
        state: structuredClone(state),
        history: structuredClone([...history]),
        workspace: structuredClone(workspace),
        changed: false,
    }
    const calls = new Map<string, Set<string>>()
    for (const message of messages) {
        const messageCalls = calls.get(message.info.id) ?? new Set<string>()
        for (const part of message.parts) {
            if (part.type === "tool") messageCalls.add(part.callID)
        }
        calls.set(message.info.id, messageCalls)
    }
    const hasCall = (messageId: string, callId: string) =>
        calls.get(messageId)?.has(callId) ?? false
    const survives = (operation: { messageId: string; callId: string; tool: string }) =>
        operation.tool.startsWith("command:")
            ? calls.has(operation.messageId)
            : hasCall(operation.messageId, operation.callId)
    const hasEntry = (episode: HousekeepingEpisode) =>
        hasCall(episode.entryMessageId, episode.entryCallId)
    const hasLeave = (episode: HousekeepingEpisode) =>
        !!episode.completed &&
        hasCall(episode.completed.leaveMessageId, episode.completed.leaveCallId)
    const compacted = (episode: HousekeepingEpisode) =>
        result.state.lastCompaction > 0 && !hasEntry(episode)
    const requiresUndo = (episode: HousekeepingEpisode) =>
        !!episode.completed && !compacted(episode) && (!hasEntry(episode) || !hasLeave(episode))
    const undo = result.history.filter(requiresUndo).reverse()
    const undoIds = new Set(undo.map((episode) => episode.id))

    for (const episode of [...undo, ...result.history.filter((item) => !undoIds.has(item.id))]) {
        if (compacted(episode)) continue
        const active =
            result.workspace?.reference.episodeId === episode.reference.episodeId
                ? result.workspace
                : null

        if (episode.completed && requiresUndo(episode)) {
            if (!episode.reverted) {
                const application = await repository.readApplication(
                    episode.sessionId,
                    episode.reference,
                    episode.completed.application,
                )
                restoreHousekeepingApplication(result.state, application, "undo")
                result.state.contentRevision = episode.baseRevision
                episode.reverted = true
                result.changed = true
            }
        } else if (
            episode.completed &&
            episode.reverted &&
            hasEntry(episode) &&
            hasLeave(episode)
        ) {
            const application = await repository.readApplication(
                episode.sessionId,
                episode.reference,
                episode.completed.application,
            )
            restoreHousekeepingApplication(result.state, application, "redo")
            result.state.contentRevision = episode.baseRevision + 1
            episode.reverted = false
            if (active) result.workspace = null
            result.changed = true
            continue
        }

        if (!hasEntry(episode)) {
            if (active) {
                result.workspace = null
                episode.reverted = true
                result.changed = true
            }
            continue
        }
        if (hasLeave(episode)) continue

        const survivingOperations = episode.operations.filter(survives)
        if (active) {
            const staged = active.staging.operations
            const survivingStaged = staged.filter(survives)
            if (survivingStaged.length === staged.length) continue
            const selected = survivingOperations.filter((operation) =>
                survivingStaged.some(
                    (item) =>
                        item.messageId === operation.messageId && item.callId === operation.callId,
                ),
            )
            const checkpoint = selected.at(-1)?.checkpoint ?? episode.entryCheckpoint
            const reference = { ...episode.reference, checkpoint }
            const staging = await repository.readCheckpoint(episode.sessionId, reference)
            result.workspace = { reference, staging }
            if (!episode.completed) {
                episode.reference = structuredClone(reference)
                episode.operations = selected
            }
            result.changed = true
        } else if (episode.completed) {
            const checkpoint = survivingOperations.at(-1)?.checkpoint ?? episode.entryCheckpoint
            const reference = { ...episode.reference, checkpoint }
            const staging = await repository.readCheckpoint(episode.sessionId, reference)
            result.workspace = { reference, staging }
            result.changed = true
        }
    }
    return result
}
