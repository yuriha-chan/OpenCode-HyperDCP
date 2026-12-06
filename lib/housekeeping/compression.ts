import type { CompressionBlock, PruneMessagesState } from "../state/types"
import { rebuildCompressionBlockIndexes } from "../messages/sync"
import type { HousekeepingEdit } from "./staging"
import { readWorkingBlock, type HousekeepingBlockEdit } from "./staging-block"

export async function readCompressionMessages(
    measurements: PruneMessagesState,
    pruneTokenCounter: number,
    entryBlocks: readonly CompressionBlock[],
    edits: readonly HousekeepingEdit[],
): Promise<{ messages: PruneMessagesState; pruneTokenCounter: number }> {
    const messages = structuredClone(measurements)
    const entryById = new Map(entryBlocks.map((block) => [block.blockId, block]))
    const blockIds = new Set(entryById.keys())
    const blockEdits = edits.filter(
        (edit): edit is HousekeepingBlockEdit => edit.kind === "create-block" || "blockId" in edit,
    )
    const tokenCounts = new Map(
        [...measurements.byMessageId].map(([id, value]) => [id, value.tokenCount]),
    )
    for (const edit of edits) {
        if (edit.kind === "prune-tools") pruneTokenCounter = 0
        if (edit.kind !== "create-block") continue
        blockIds.add(edit.block.blockId)
        pruneTokenCounter = 0
        for (const { messageId, tokenCount } of edit.selectedMessages)
            tokenCounts.set(messageId, Math.max(tokenCounts.get(messageId) ?? 0, tokenCount))
    }
    messages.blocksById = new Map()
    for (const blockId of blockIds) {
        const value = await readWorkingBlock(
            async () => entryById.get(blockId),
            blockEdits,
            blockId,
        )
        if (!value) continue
        messages.blocksById.set(blockId, value.block)
        messages.nextBlockId = Math.max(messages.nextBlockId, blockId + 1)
        messages.nextRunId = Math.max(messages.nextRunId, value.block.runId + 1)
        for (const id of value.block.effectiveMessageIds)
            if (!tokenCounts.has(id)) tokenCounts.set(id, 0)
    }
    rebuildCompressionBlockIndexes(messages, tokenCounts)
    for (const [id, tokenCount] of tokenCounts)
        if (!messages.byMessageId.has(id))
            messages.byMessageId.set(id, { tokenCount, allBlockIds: [], activeBlockIds: [] })
    return { messages, pruneTokenCounter }
}
