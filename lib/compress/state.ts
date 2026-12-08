import type { CompressionBlock, PruneMessagesState, SessionState } from "../state"
import { filterToActive } from "../messages/coverage"
import type {
    AppliedCompressionResult,
    CompressionCreation,
    CompressionStateInput,
    SelectionResolution,
} from "./types"

export { COMPRESSED_BLOCK_HEADER, wrapCompressedSummary } from "../summary-text"

export function allocateBlockId(messages: PruneMessagesState): number {
    const next = messages.nextBlockId
    if (!Number.isInteger(next) || next < 1) {
        messages.nextBlockId = 2
        return 1
    }

    messages.nextBlockId = next + 1
    return next
}

export function allocateRunId(messages: PruneMessagesState): number {
    const next = messages.nextRunId
    if (!Number.isInteger(next) || next < 1) {
        messages.nextRunId = 2
        return 1
    }

    messages.nextRunId = next + 1
    return next
}

export function attachCompressionDuration(
    messagesState: PruneMessagesState,
    messageId: string,
    callId: string,
    durationMs: number,
): number {
    if (typeof durationMs !== "number" || !Number.isFinite(durationMs)) {
        return 0
    }

    let updates = 0
    for (const block of messagesState.blocksById.values()) {
        if (block.compressMessageId !== messageId || block.compressCallId !== callId) {
            continue
        }

        block.durationMs = durationMs
        updates++
    }

    return updates
}

export function resolveCompressionCreation(
    messagesState: PruneMessagesState,
    pruneTokenCounter: number,
    input: CompressionStateInput,
    selection: SelectionResolution,
    anchorMessageId: string,
    blockId: number,
    summary: string,
    consumedBlockIds: number[],
    createdAt: number,
): CompressionCreation {
    const activeMessageIds = messagesState.activeMessageIds
    if (activeMessageIds.length > 0) {
        const activeSet = new Set(activeMessageIds)
        const onChainMessageIds = filterToActive(selection.messageIds, activeSet)
        if (onChainMessageIds === null) {
            throw new Error(
                "Compression range contains no messages on the active conversation branch.",
            )
        }
        selection.messageIds = onChainMessageIds
    }

    const consumed = [...new Set(consumedBlockIds.filter((id) => Number.isInteger(id) && id > 0))]
    for (const block of messagesState.blocksById.values()) {
        if (!block.active) continue
        if (consumed.includes(block.blockId)) continue
        for (const msgId of selection.messageIds) {
            if (block.effectiveMessageIds.includes(msgId)) {
                throw new Error(
                    `Overlap with existing block b${block.blockId} (${block.startId} → ${block.endId}). ` +
                        `Use expand_block + edit_summary to update the existing block instead of creating a new one.`,
                )
            }
        }
    }

    const included = [...consumed]

    const effectiveMessageIds = new Set<string>(selection.messageIds)
    const effectiveToolIds = new Set<string>(selection.toolIds)

    for (const consumedBlockId of consumed) {
        const consumedBlock = messagesState.blocksById.get(consumedBlockId)
        if (!consumedBlock) {
            continue
        }
        for (const messageId of consumedBlock.effectiveMessageIds) {
            effectiveMessageIds.add(messageId)
        }
        for (const toolId of consumedBlock.effectiveToolIds) {
            effectiveToolIds.add(toolId)
        }
    }

    const initiallyActiveToolIds = new Set<string>()
    for (const activeBlockId of messagesState.activeBlockIds) {
        const activeBlock = messagesState.blocksById.get(activeBlockId)
        if (!activeBlock || !activeBlock.active) {
            continue
        }

        for (const toolId of activeBlock.effectiveToolIds) {
            initiallyActiveToolIds.add(toolId)
        }
    }

    const block: CompressionBlock = {
        blockId,
        runId: input.runId,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 0,
        summaryTokens: input.summaryTokens,
        durationMs: 0,
        mode: input.mode,
        topic: input.topic,
        batchTopic: input.batchTopic,
        startId: input.startId,
        endId: input.endId,
        anchorMessageId,
        compressMessageId: input.compressMessageId,
        compressCallId: input.compressCallId,
        includedBlockIds: included,
        consumedBlockIds: consumed,
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [...effectiveMessageIds],
        effectiveToolIds: [...effectiveToolIds],
        createdAt,
        summary,
        summaryVersions: [],
        activeVersionIndex: 1,
    }

    const selectedMessages = selection.messageIds.map((messageId) => ({
        messageId,
        tokenCount: Math.max(
            messagesState.byMessageId.get(messageId)?.tokenCount ??
                (selection.messageTokenById.get(messageId) || 0),
            selection.messageTokenById.get(messageId) || 0,
        ),
    }))
    block.directMessageIds = [...selection.messageIds]
    block.directToolIds = [...effectiveToolIds].filter((id) => !initiallyActiveToolIds.has(id))
    block.compressedTokens = selectedMessages.reduce(
        (total, message) => total + message.tokenCount,
        0,
    )

    return {
        block,
        selectedMessages,
        inheritedMessageIds: block.effectiveMessageIds.filter(
            (id) => !selection.messageTokenById.has(id) && messagesState.byMessageId.has(id),
        ),
        pruneTokens: pruneTokenCounter + block.compressedTokens,
    }
}

export function applyCompressionCreation(
    state: SessionState,
    creation: CompressionCreation,
): AppliedCompressionResult {
    const result = applyCompressionCreationMessages(state.prune.messages, creation)
    state.stats.totalPruneTokens += creation.pruneTokens
    state.stats.pruneTokenCounter = 0
    return result
}

export function applyCompressionCreationMessages(
    messagesState: PruneMessagesState,
    creation: CompressionCreation,
): AppliedCompressionResult {
    const block = structuredClone(creation.block)
    const { blockId, anchorMessageId, createdAt } = block
    messagesState.blocksById.set(blockId, block)
    messagesState.activeBlockIds.add(blockId)
    messagesState.activeByAnchorMessageId.set(anchorMessageId, blockId)

    for (const consumedBlockId of block.consumedBlockIds) {
        const consumedBlock = messagesState.blocksById.get(consumedBlockId)
        if (!consumedBlock) continue
        consumedBlock.active = false
        consumedBlock.deactivatedAt = createdAt
        messagesState.activeBlockIds.delete(consumedBlockId)
        if (
            messagesState.activeByAnchorMessageId.get(consumedBlock.anchorMessageId) ===
            consumedBlockId
        ) {
            messagesState.activeByAnchorMessageId.delete(consumedBlock.anchorMessageId)
        }
        for (const entry of messagesState.byMessageId.values()) {
            entry.activeBlockIds = entry.activeBlockIds.filter((id) => id !== consumedBlockId)
        }
    }

    for (const { messageId, tokenCount } of creation.selectedMessages) {
        const existing = messagesState.byMessageId.get(messageId)

        if (!existing) {
            messagesState.byMessageId.set(messageId, {
                tokenCount,
                allBlockIds: [blockId],
                activeBlockIds: [blockId],
            })
            continue
        }

        existing.tokenCount = Math.max(existing.tokenCount, tokenCount)
        if (!existing.allBlockIds.includes(blockId)) {
            existing.allBlockIds.push(blockId)
        }
        if (!existing.activeBlockIds.includes(blockId)) {
            existing.activeBlockIds.push(blockId)
        }
    }

    for (const messageId of creation.inheritedMessageIds) {
        const existing = messagesState.byMessageId.get(messageId)
        if (!existing) {
            continue
        }
        if (!existing.allBlockIds.includes(blockId)) {
            existing.allBlockIds.push(blockId)
        }
        if (!existing.activeBlockIds.includes(blockId)) {
            existing.activeBlockIds.push(blockId)
        }
    }

    return {
        compressedTokens: block.compressedTokens,
        messageIds: [...block.directMessageIds],
        newlyCompressedMessageIds: [...block.directMessageIds],
        newlyCompressedToolIds: [...block.directToolIds],
    }
}

export function applyCompressionState(
    state: SessionState,
    input: CompressionStateInput,
    selection: SelectionResolution,
    anchorMessageId: string,
    blockId: number,
    summary: string,
    consumedBlockIds: number[],
    _preExistingActiveMessages?: Set<string>,
): AppliedCompressionResult {
    return applyCompressionCreation(
        state,
        resolveCompressionCreation(
            state.prune.messages,
            state.stats.pruneTokenCounter,
            input,
            selection,
            anchorMessageId,
            blockId,
            summary,
            consumedBlockIds,
            Date.now(),
        ),
    )
}
