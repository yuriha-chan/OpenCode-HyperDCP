import type { CompressionCreation } from "../compress/types"
import { applyCompressionCreation } from "../compress/state"
import { isDeepStrictEqual } from "node:util"
import { rebuildCompressionBlockIndexes } from "../messages/sync"
import type { Memo } from "../memo"
import type { CompressionBlock, SessionState, SkillContext } from "../state/types"
import type { HousekeepingEntry } from "./repository"
import type { HousekeepingStaging } from "./staging"
import { readWorkingMemo, type HousekeepingMemoEdit } from "./staging-memo"
import {
    materializeSummaryDocument,
    readWorkingBlock,
    type HousekeepingBlockEdit,
} from "./staging-block"

export interface BlockApplication {
    blockId: number
    summary?: { before: string; after: string }
    summaryVersions?: { before: string[]; after: string[] }
    activeVersionIndex?: { before: number; after: number }
    endId?: { before: string; after: string }
    effectiveMessageIds?: { before: string[]; after: string[] }
    active?: { before: boolean; after: boolean }
    deactivatedByUser?: { before: boolean; after: boolean }
    deactivatedAt?: { before: number | undefined; after: number | undefined }
    deactivatedByBlockId?: { before: number | undefined; after: number | undefined }
}

export interface HousekeepingApplication {
    creations: CompressionCreation[]
    blocks: BlockApplication[]
    tools: Array<{ callId: string; before: number | undefined; after: number | undefined }>
    memo?: { before: Memo | null; after: Memo | null }
    protectedSkills?: { before: SkillContext[]; after: SkillContext[] }
    removedAnchors: {
        contextLimit: string[]
        turn: string[]
        iteration: string[]
    }
    accounting: {
        totalPruneTokens: number
        pruneTokenCounter: number
    }
}

export async function applyHousekeepingStaging(
    state: SessionState,
    entry: HousekeepingEntry,
    staging: HousekeepingStaging,
): Promise<HousekeepingApplication> {
    const edits = [
        ...staging.entryEdits,
        ...staging.operations.flatMap((operation) => operation.edits),
    ]
    const memoEdits = edits.filter(
        (edit): edit is HousekeepingMemoEdit =>
            edit.kind === "edit-memo" ||
            edit.kind === "replace-memo" ||
            edit.kind === "replace-todo-status",
    )
    const blockEdits = edits.filter(
        (edit): edit is HousekeepingBlockEdit =>
            edit.kind !== "edit-memo" &&
            edit.kind !== "replace-memo" &&
            edit.kind !== "replace-todo-status" &&
            edit.kind !== "prune-tools" &&
            edit.kind !== "change-compression-savings",
    )
    const memo = memoEdits.length
        ? await readWorkingMemo(async () => entry.memo, memoEdits)
        : state.memo
    const entryBlocks = new Map(entry.blocks.map((block) => [block.blockId, block]))
    const blockIds = new Set<number>()
    const creations: CompressionCreation[] = []
    for (const edit of blockEdits) {
        if (edit.kind === "create-block") {
            creations.push(structuredClone(edit))
            blockIds.add(edit.block.blockId)
            for (const id of edit.block.consumedBlockIds) {
                if (
                    entryBlocks.has(id) ||
                    creations.some((creation) => creation.block.blockId === id)
                )
                    blockIds.add(id)
            }
        } else blockIds.add(edit.blockId)
    }
    const calculatedBlocks = new Map<number, CompressionBlock>()
    for (const blockId of blockIds) {
        const calculated = await readWorkingBlock(
            async () => entryBlocks.get(blockId),
            blockEdits,
            blockId,
        )
        if (!calculated) throw new Error(`Block ${blockId} not found.`)
        materializeSummaryDocument(calculated.block, calculated.pendingDocument)
        calculatedBlocks.set(blockId, calculated.block)
    }
    const application: HousekeepingApplication = {
        creations: [],
        blocks: [],
        tools: [],
        removedAnchors: {
            contextLimit: [...state.nudges.contextLimitAnchors],
            turn: [...state.nudges.turnNudgeAnchors],
            iteration: [...state.nudges.iterationNudgeAnchors],
        },
        accounting: { totalPruneTokens: 0, pruneTokenCounter: 0 },
    }
    const createdIds = new Set(creations.map((creation) => creation.block.blockId))
    for (const [id, block] of calculatedBlocks) {
        if (createdIds.has(id)) continue
        const previous = state.prune.messages.blocksById.get(id)
        if (!previous) throw new Error(`Block ${id} not found.`)
        const change = describeBlockApplication(previous, block)
        if (change) application.blocks.push(change)
    }
    application.memo = changedValue(state.memo, memo)
    application.protectedSkills = changedValue(state.protectedSkills, state.loadedSkills)
    const previousTotal = state.stats.totalPruneTokens
    const previousCounter = state.stats.pruneTokenCounter
    const previousTools = new Map<string, number | undefined>()
    for (const edit of edits) {
        if (edit.kind === "change-compression-savings") {
            state.stats.totalPruneTokens += edit.tokens
            continue
        }
        if (edit.kind === "prune-tools") {
            for (const tool of edit.tools) {
                if (!previousTools.has(tool.callId))
                    previousTools.set(tool.callId, state.prune.tools.get(tool.callId))
                state.prune.tools.set(tool.callId, tool.tokenCount)
            }
            state.stats.totalPruneTokens += edit.pruneTokens
            state.stats.pruneTokenCounter = 0
            continue
        }
        if (edit.kind !== "create-block") continue
        const creation = edit
        const resolved: CompressionCreation = {
            block: calculatedBlocks.get(creation.block.blockId)!,
            selectedMessages: creation.selectedMessages,
            inheritedMessageIds: creation.inheritedMessageIds,
            pruneTokens: creation.pruneTokens,
        }
        application.creations.push(structuredClone(resolved))
        applyCompressionCreation(state, resolved)
    }
    for (const [callId, before] of previousTools) {
        const after = state.prune.tools.get(callId)
        if (before !== after) application.tools.push({ callId, before, after })
    }
    for (const change of application.blocks) restoreBlockFields(state, change, "redo")
    if (application.memo) state.memo = structuredClone(application.memo.after)
    if (application.protectedSkills)
        state.protectedSkills = structuredClone(application.protectedSkills.after)
    state.nudges.contextLimitAnchors.clear()
    state.nudges.turnNudgeAnchors.clear()
    state.nudges.iterationNudgeAnchors.clear()
    application.accounting.totalPruneTokens = state.stats.totalPruneTokens - previousTotal
    application.accounting.pruneTokenCounter = state.stats.pruneTokenCounter - previousCounter
    rebuildApplicationCoverage(state, application)
    return application
}

export function restoreHousekeepingApplication(
    state: SessionState,
    application: HousekeepingApplication,
    direction: "undo" | "redo",
): void {
    const messages = state.prune.messages
    for (const creation of application.creations) {
        const current = messages.blocksById.get(creation.block.blockId)
        if (direction === "undo") {
            if (current && sameCreatedBlock(current, creation.block))
                messages.blocksById.delete(creation.block.blockId)
        } else if (!current)
            messages.blocksById.set(creation.block.blockId, structuredClone(creation.block))
    }
    for (const change of application.blocks) restoreBlockFields(state, change, direction)
    for (const change of application.tools) {
        const value = restoreValue(state.prune.tools.get(change.callId), change, direction)
        if (value === undefined) state.prune.tools.delete(change.callId)
        else state.prune.tools.set(change.callId, value)
    }
    if (application.memo) state.memo = restoreValue(state.memo, application.memo, direction)
    if (application.protectedSkills)
        state.protectedSkills = restoreValue(
            state.protectedSkills,
            application.protectedSkills,
            direction,
        )
    restoreAnchors(
        state.nudges.contextLimitAnchors,
        application.removedAnchors.contextLimit,
        direction,
    )
    restoreAnchors(state.nudges.turnNudgeAnchors, application.removedAnchors.turn, direction)
    restoreAnchors(
        state.nudges.iterationNudgeAnchors,
        application.removedAnchors.iteration,
        direction,
    )
    const sign = direction === "undo" ? -1 : 1
    state.stats.totalPruneTokens += sign * application.accounting.totalPruneTokens
    state.stats.pruneTokenCounter += sign * application.accounting.pruneTokenCounter
    rebuildApplicationCoverage(state, application)
}

function sameCreatedBlock(current: CompressionBlock, saved: CompressionBlock): boolean {
    return isDeepStrictEqual(
        {
            ...current,
            deactivatedAt: current.deactivatedAt,
            deactivatedByBlockId: current.deactivatedByBlockId,
        },
        {
            ...saved,
            deactivatedAt: saved.deactivatedAt,
            deactivatedByBlockId: saved.deactivatedByBlockId,
        },
    )
}

function changedValue<T>(before: T, after: T): { before: T; after: T } | undefined {
    return isDeepStrictEqual(before, after) ? undefined : structuredClone({ before, after })
}

export function describeBlockApplication(
    before: CompressionBlock,
    after: CompressionBlock,
): BlockApplication | undefined {
    const fields = {
        summary: changedValue(before.summary, after.summary),
        summaryVersions: changedValue(before.summaryVersions, after.summaryVersions),
        activeVersionIndex: changedValue(before.activeVersionIndex, after.activeVersionIndex),
        endId: changedValue(before.endId, after.endId),
        effectiveMessageIds: changedValue(before.effectiveMessageIds, after.effectiveMessageIds),
        active: changedValue(before.active, after.active),
        deactivatedByUser: changedValue(before.deactivatedByUser, after.deactivatedByUser),
        deactivatedAt: changedValue(before.deactivatedAt, after.deactivatedAt),
        deactivatedByBlockId: changedValue(before.deactivatedByBlockId, after.deactivatedByBlockId),
    }
    return Object.values(fields).some((value) => value !== undefined)
        ? { blockId: before.blockId, ...fields }
        : undefined
}

function restoreValue<T>(
    current: T,
    change: { before: T; after: T },
    direction: "undo" | "redo",
): T {
    const from = direction === "undo" ? change.after : change.before
    const to = direction === "undo" ? change.before : change.after
    return isDeepStrictEqual(current, from) ? structuredClone(to) : current
}

function restoreBlockFields(
    state: SessionState,
    change: BlockApplication,
    direction: "undo" | "redo",
): void {
    const block = state.prune.messages.blocksById.get(change.blockId)
    if (!block) return
    if (change.summary) block.summary = restoreValue(block.summary, change.summary, direction)
    if (change.summaryVersions)
        block.summaryVersions = restoreValue(
            block.summaryVersions,
            change.summaryVersions,
            direction,
        )
    if (change.activeVersionIndex)
        block.activeVersionIndex = restoreValue(
            block.activeVersionIndex,
            change.activeVersionIndex,
            direction,
        )
    if (change.endId) block.endId = restoreValue(block.endId, change.endId, direction)
    if (change.effectiveMessageIds)
        block.effectiveMessageIds = restoreValue(
            block.effectiveMessageIds,
            change.effectiveMessageIds,
            direction,
        )
    if (change.active) block.active = restoreValue(block.active, change.active, direction)
    if (change.deactivatedByUser)
        block.deactivatedByUser = restoreValue(
            block.deactivatedByUser,
            change.deactivatedByUser,
            direction,
        )
    if (change.deactivatedAt)
        block.deactivatedAt = restoreValue(block.deactivatedAt, change.deactivatedAt, direction)
    if (change.deactivatedByBlockId)
        block.deactivatedByBlockId = restoreValue(
            block.deactivatedByBlockId,
            change.deactivatedByBlockId,
            direction,
        )
}

function restoreAnchors(
    target: Set<string>,
    removed: readonly string[],
    direction: "undo" | "redo",
): void {
    for (const anchor of removed) {
        if (direction === "undo") target.add(anchor)
        else target.delete(anchor)
    }
}

function rebuildApplicationCoverage(
    state: SessionState,
    application: HousekeepingApplication,
): void {
    const messages = state.prune.messages
    const touched = new Set<string>()
    const selectedCounts = new Map<string, number>()
    for (const creation of application.creations) {
        for (const id of creation.block.effectiveMessageIds) touched.add(id)
        for (const message of creation.selectedMessages) {
            selectedCounts.set(
                message.messageId,
                Math.max(selectedCounts.get(message.messageId) ?? 0, message.tokenCount),
            )
        }
        messages.nextBlockId = Math.max(messages.nextBlockId, creation.block.blockId + 1)
        messages.nextRunId = Math.max(messages.nextRunId, creation.block.runId + 1)
    }
    for (const change of application.blocks) {
        for (const id of change.effectiveMessageIds?.before ?? []) touched.add(id)
        for (const id of change.effectiveMessageIds?.after ?? []) touched.add(id)
        for (const id of messages.blocksById.get(change.blockId)?.effectiveMessageIds ?? [])
            touched.add(id)
    }
    const tokenCounts = new Map<string, number>()
    for (const messageId of touched) {
        tokenCounts.set(
            messageId,
            Math.max(
                messages.byMessageId.get(messageId)?.tokenCount ?? 0,
                selectedCounts.get(messageId) ?? 0,
            ),
        )
    }
    rebuildCompressionBlockIndexes(messages, tokenCounts)
}
