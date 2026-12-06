import { isDeepStrictEqual } from "node:util"
import type { CompressionCreation } from "../compress/types"
import type { HousekeepingWorkspace } from "../housekeeping/acceptance"
import {
    describeBlockApplication,
    type BlockApplication,
    type HousekeepingApplication,
} from "../housekeeping/application"
import type {
    HousekeepingEpisode,
    HousekeepingOperationCheckpoint,
} from "../housekeeping/episodes"
import {
    createHousekeepingRepository,
    type HousekeepingEntry,
    type HousekeepingRepository,
} from "../housekeeping/repository"
import type {
    CompressionReport,
    HousekeepingEdit,
    HousekeepingStaging,
} from "../housekeeping/staging"
import { isRecord } from "./housekeeping-draft-codec"
import { readHousekeepingCheckpoint } from "./housekeeping-draft-store"
import type {
    CompressionBlock,
    HousekeepingDraft,
    HousekeepingDraftRef,
    HousekeepingSnapshotRef,
} from "./types"

interface V101SourcePart {
    messageId: string
    partId: string | null
}

interface V101OperationRecord {
    callId: string
    messageId: string
    partId: string | null
    tool: string
    input: unknown
    result: string
}

interface V101OperationResult {
    result: string
}

interface V101Notification {
    blockId: number
    runId: number
    summary: string
    summaryTokens: number
}

interface V101Completed {
    leaveMessageId: string
    leavePartId: string | null
    leaveCallId: string
    receipt: string
    commitRevision: number
    committedDraftRef: HousekeepingDraftRef
}

interface V101HousekeepingTransaction {
    id: string
    sessionId: string
    entryMessageId: string
    entryPartId: string | null
    entryCallId: string
    entryCreatedAt: number
    sourceParts: V101SourcePart[]
    baseRevision: number
    baseRef: HousekeepingSnapshotRef
    draftRef: HousekeepingDraftRef
    operations: Record<string, string>
    operationResults: Record<string, V101OperationResult>
    operationRecords: V101OperationRecord[]
    entryGuidance?: string
    notifications?: V101Notification[]
    batchTopic?: string
    operationOrder: string[]
    operationDraftRefs: Record<string, HousekeepingDraftRef>
    reverted?: boolean
    completed?: V101Completed
}

function isReleasedTransaction(value: unknown): value is Record<string, unknown> {
    return (
        isRecord(value) &&
        isRecord(value.baseRef) &&
        value.baseRef.kind === "snapshot" &&
        Array.isArray(value.sourceParts)
    )
}

function asTransaction(value: Record<string, unknown>): V101HousekeepingTransaction {
    return value as unknown as V101HousekeepingTransaction
}

function operationKey(messageId: string, callId: string): string {
    return `${messageId}\0${callId}`
}

function normalizedSourceMessageIds(parts: readonly V101SourcePart[]): string[] {
    const messageIds: string[] = []
    const seen = new Set<string>()
    for (const part of parts) {
        if (seen.has(part.messageId)) continue
        seen.add(part.messageId)
        messageIds.push(part.messageId)
    }
    return messageIds
}

function withoutPendingFields(block: CompressionBlock): CompressionBlock {
    const clone = structuredClone(block)
    delete clone.pendingEditBuffer
    delete clone.pendingExpandedMessageIds
    return clone
}

function savedCreation(block: CompressionBlock, draft: HousekeepingDraft): CompressionCreation {
    const selectedMessages = block.directMessageIds.map((messageId) => {
        const entry = draft.prune.messages.byMessageId.get(messageId)
        if (!entry)
            throw new Error(
                `Released housekeeping block ${block.blockId} selects message ${messageId} without a saved token measurement.`,
            )
        return { messageId, tokenCount: entry.tokenCount }
    })
    const selectedIds = new Set(selectedMessages.map((message) => message.messageId))
    return {
        block: withoutPendingFields(block),
        selectedMessages,
        inheritedMessageIds: block.effectiveMessageIds.filter(
            (messageId) => !selectedIds.has(messageId),
        ),
        pruneTokens: 0,
    }
}

function existingBlockChanges(
    before: CompressionBlock,
    after: CompressionBlock,
): HousekeepingEdit[] {
    const edits: HousekeepingEdit[] = []
    if (!isDeepStrictEqual(before.summary, after.summary))
        edits.push({
            kind: "replace-original-summary",
            blockId: after.blockId,
            document: after.summary,
        })

    const appendedVersions = after.summaryVersions.slice(before.summaryVersions.length)
    if (after.pendingEditBuffer !== undefined) {
        edits.push({
            kind: "replace-summary",
            blockId: after.blockId,
            document: after.pendingEditBuffer,
        })
        for (const document of appendedVersions)
            edits.push({ kind: "add-summary-version", blockId: after.blockId, document })
    } else if (before.pendingEditBuffer !== undefined) {
        edits.push({
            kind: "select-version",
            blockId: after.blockId,
            version: before.activeVersionIndex,
        })
        for (const document of appendedVersions.slice(1))
            edits.push({ kind: "add-summary-version", blockId: after.blockId, document })
    } else {
        for (const document of appendedVersions)
            edits.push({ kind: "add-summary-version", blockId: after.blockId, document })
    }

    if (before.activeVersionIndex !== after.activeVersionIndex)
        edits.push({
            kind: "select-stored-version",
            blockId: after.blockId,
            version: after.activeVersionIndex,
        })

    const addedMessageIds = new Set<string>()
    for (const messageId of [
        ...after.effectiveMessageIds,
        ...(after.pendingExpandedMessageIds ?? []),
    ]) {
        if (before.effectiveMessageIds.includes(messageId)) continue
        addedMessageIds.add(messageId)
    }
    if (before.endId !== after.endId || addedMessageIds.size > 0)
        edits.push({
            kind: "expand-coverage",
            blockId: after.blockId,
            endId: after.endId,
            messageIds: [...addedMessageIds],
        })

    if (
        before.active !== after.active ||
        before.deactivatedByUser !== after.deactivatedByUser ||
        !isDeepStrictEqual(before.deactivatedAt, after.deactivatedAt) ||
        !isDeepStrictEqual(before.deactivatedByBlockId, after.deactivatedByBlockId)
    )
        edits.push({
            kind: "set-activation",
            blockId: after.blockId,
            active: after.active,
            deactivatedByUser: after.deactivatedByUser,
            ...(after.deactivatedAt !== undefined
                ? { deactivatedAt: after.deactivatedAt }
                : {}),
            ...(after.deactivatedByBlockId !== undefined
                ? { deactivatedByBlockId: after.deactivatedByBlockId }
                : {}),
        })

    return edits
}

function v101StagedChanges(
    before: HousekeepingDraft,
    after: HousekeepingDraft,
): HousekeepingEdit[] {
    const edits: HousekeepingEdit[] = []
    if (!isDeepStrictEqual(before.memo, after.memo))
        edits.push({ kind: "replace-memo", memo: structuredClone(after.memo) })

    for (const [blockId, afterBlock] of after.prune.messages.blocksById) {
        const beforeBlock = before.prune.messages.blocksById.get(blockId)
        if (!beforeBlock) {
            edits.push({ kind: "create-block", ...savedCreation(afterBlock, after) })
            continue
        }
        edits.push(...existingBlockChanges(beforeBlock, afterBlock))
    }

    const changedTools: Array<{ callId: string; tokenCount: number }> = []
    for (const [callId, tokenCount] of after.prune.tools) {
        if (before.prune.tools.get(callId) === tokenCount) continue
        changedTools.push({ callId, tokenCount })
    }
    if (changedTools.length > 0)
        edits.push({
            kind: "prune-tools",
            tools: changedTools,
            pruneTokens:
                after.stats.pruneTokenCounter === 0 ? before.stats.pruneTokenCounter : 0,
        })

    let savedContribution = 0
    for (const edit of edits)
        if (edit.kind === "prune-tools") savedContribution += edit.pruneTokens
    const residual =
        after.stats.totalPruneTokens - before.stats.totalPruneTokens - savedContribution
    if (residual !== 0)
        edits.push({ kind: "change-compression-savings", tokens: residual })

    return edits
}

function operationCompressionReport(
    source: V101HousekeepingTransaction,
    edits: readonly HousekeepingEdit[],
    input: unknown,
): CompressionReport {
    const entries = (source.notifications ?? []).filter((notification) =>
        edits.some(
            (edit) =>
                edit.kind === "create-block" && edit.block.blockId === notification.blockId,
        ),
    )
    const topic =
        entries.length > 0 && isRecord(input) && typeof input.topic === "string"
            ? input.topic
            : undefined
    return topic === undefined ? { entries } : { entries, topic }
}

async function buildCompletedApplication(
    sessionId: string,
    source: V101HousekeepingTransaction,
): Promise<HousekeepingApplication> {
    if (!source.completed)
        throw new Error(`Released housekeeping ${source.id} has no completion detail.`)
    const base = (await readHousekeepingCheckpoint(sessionId, source.baseRef)).base
    const committed = (
        await readHousekeepingCheckpoint(sessionId, source.completed.committedDraftRef)
    ).draft
    const creations: CompressionCreation[] = []
    const blocks: BlockApplication[] = []
    for (const [blockId, afterBlock] of committed.prune.messages.blocksById) {
        const beforeBlock = base.prune.messages.blocksById.get(blockId)
        if (!beforeBlock) {
            creations.push(savedCreation(afterBlock, committed))
            continue
        }
        const change = describeBlockApplication(beforeBlock, afterBlock)
        if (change) blocks.push(change)
    }
    const tools: HousekeepingApplication["tools"] = []
    const toolIds = new Set<string>([
        ...base.prune.tools.keys(),
        ...committed.prune.tools.keys(),
    ])
    for (const callId of toolIds) {
        const before = base.prune.tools.get(callId)
        const after = committed.prune.tools.get(callId)
        if (before === after) continue
        tools.push({ callId, before, after })
    }
    return {
        creations,
        blocks,
        tools,
        removedAnchors: {
            contextLimit: [...base.nudges.contextLimitAnchors].filter(
                (anchor) => !committed.nudges.contextLimitAnchors.has(anchor),
            ),
            turn: [...base.nudges.turnNudgeAnchors].filter(
                (anchor) => !committed.nudges.turnNudgeAnchors.has(anchor),
            ),
            iteration: [...base.nudges.iterationNudgeAnchors].filter(
                (anchor) => !committed.nudges.iterationNudgeAnchors.has(anchor),
            ),
        },
        accounting: {
            totalPruneTokens:
                committed.stats.totalPruneTokens - base.stats.totalPruneTokens,
            pruneTokenCounter:
                committed.stats.pruneTokenCounter - base.stats.pruneTokenCounter,
        },
        ...(!isDeepStrictEqual(base.memo, committed.memo)
            ? {
                  memo: {
                      before: structuredClone(base.memo),
                      after: structuredClone(committed.memo),
                  },
              }
            : {}),
        ...(!isDeepStrictEqual(base.protectedSkills, committed.protectedSkills)
            ? {
                  protectedSkills: {
                      before: structuredClone(base.protectedSkills),
                      after: structuredClone(committed.protectedSkills),
                  },
              }
            : {}),
    }
}

export async function convertV101Housekeeping(
    sessionId: string,
    historyRecords: readonly Record<string, unknown>[] | undefined,
    activeRecord: Record<string, unknown> | null | undefined,
    repository: HousekeepingRepository = createHousekeepingRepository(),
): Promise<{ history: HousekeepingEpisode[]; workspace: HousekeepingWorkspace | null } | undefined> {
    const records = historyRecords ?? []
    if (records.length === 0) return undefined
    if (!records.every(isReleasedTransaction)) return undefined
    const active = isReleasedTransaction(activeRecord) ? asTransaction(activeRecord) : undefined
    const history: HousekeepingEpisode[] = []
    let workspace: HousekeepingWorkspace | null = null

    for (const rawRecord of records) {
        const stored = asTransaction(rawRecord)
        const source =
            !stored.completed && active && active.id === stored.id ? active : stored
        const base = (await readHousekeepingCheckpoint(sessionId, source.baseRef)).base
        const entry: HousekeepingEntry = {
            episodeId: source.id,
            memo: structuredClone(base.memo),
            blocks: [...base.prune.messages.blocksById.values()].map(withoutPendingFields),
        }
        const entryRef = await repository.persistEntry(sessionId, entry)
        const staging: HousekeepingStaging = {
            entryEdits: [],
            operations: [],
            compressionReport: { entries: [] },
        }
        const operations: HousekeepingOperationCheckpoint[] = []
        let previous = base

        if (source.operationOrder.length === 0) {
            const current = await readHousekeepingCheckpoint(sessionId, source.draftRef)
            if (!isDeepStrictEqual(current.draft.memo, base.memo))
                staging.entryEdits.push({
                    kind: "replace-memo",
                    memo: structuredClone(current.draft.memo),
                })
        }

        const entryCheckpoint = await repository.persistCheckpoint(
            sessionId,
            source.id,
            entryRef,
            staging,
        )

        for (const key of source.operationOrder) {
            const operation = source.operationRecords.find(
                (candidate) =>
                    operationKey(candidate.messageId, candidate.callId) === key,
            )
            if (!operation)
                throw new Error(`Released housekeeping operation ${key} has no saved record.`)
            const draftRef = source.operationDraftRefs[key]
            if (!draftRef)
                throw new Error(
                    `Released housekeeping operation ${key} has no saved draft reference.`,
                )
            const checkpoint = await readHousekeepingCheckpoint(sessionId, draftRef)
            const edits = v101StagedChanges(previous, checkpoint.draft)
            const result =
                source.operationResults[key]?.result ??
                source.operations[key] ??
                operation.result
            staging.operations.push({
                messageId: operation.messageId,
                callId: operation.callId,
                tool: operation.tool,
                input: structuredClone(operation.input),
                result,
                edits,
            })
            const report = operationCompressionReport(source, edits, operation.input)
            if (report.entries.length > 0)
                staging.compressionReport.entries.push(...report.entries)
            if (report.topic !== undefined) staging.compressionReport.topic = report.topic
            const checkpointRef = await repository.persistCheckpoint(
                sessionId,
                source.id,
                entryRef,
                staging,
            )
            operations.push({
                messageId: operation.messageId,
                callId: operation.callId,
                tool: operation.tool,
                checkpoint: checkpointRef,
            })
            previous = checkpoint.draft
        }

        const reference = {
            episodeId: source.id,
            entry: entryRef,
            checkpoint: operations.at(-1)?.checkpoint ?? entryCheckpoint,
        }
        let completed: HousekeepingEpisode["completed"]
        if (source.completed) {
            const application = await buildCompletedApplication(sessionId, source)
            const applicationRef = await repository.persistApplication(
                sessionId,
                reference,
                application,
            )
            completed = {
                leaveMessageId: source.completed.leaveMessageId,
                leaveCallId: source.completed.leaveCallId,
                receipt: source.completed.receipt,
                commitRevision: source.completed.commitRevision,
                application: applicationRef,
            }
        }
        const episode: HousekeepingEpisode = {
            id: source.id,
            sessionId: source.sessionId,
            entryMessageId: source.entryMessageId,
            entryCallId: source.entryCallId,
            entryCreatedAt: source.entryCreatedAt,
            sourceMessageIds: normalizedSourceMessageIds(source.sourceParts),
            baseRevision: source.baseRevision,
            ...(source.entryGuidance !== undefined
                ? { entryGuidance: source.entryGuidance }
                : {}),
            reference,
            entryCheckpoint,
            operations,
            ...(source.reverted ? { reverted: true } : {}),
            ...(completed ? { completed } : {}),
        }
        history.push(episode)
        if (!completed) workspace = { reference, staging }
    }

    return { history, workspace }
}
