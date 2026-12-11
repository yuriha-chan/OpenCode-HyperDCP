import type { PruneMessagesState, SessionState, WithParts } from "../state"
import type { CompressionBlock } from "../state/types"
import type { Logger } from "../logger"
import { countAllMessageTokens } from "../token-utils"
import { onChainCoverage } from "./coverage"
import { housekeepingHistoryEntry } from "../housekeeping/episodes"
import { planHousekeepingHistory, type HousekeepingHistoryEntry } from "../housekeeping/history"

function sortBlocksByCreation(
    a: { createdAt: number; blockId: number },
    b: { createdAt: number; blockId: number },
): number {
    const createdAtDiff = a.createdAt - b.createdAt
    if (createdAtDiff !== 0) {
        return createdAtDiff
    }
    return a.blockId - b.blockId
}

export function resolveCompressionBlockActivity(
    block: CompressionBlock,
    messageIds: ReadonlySet<string>,
    at: number,
): {
    active: boolean
    deactivatedAt: number | undefined
    deactivatedByBlockId: number | undefined
    missingOrigin: boolean
} {
    const hasOriginMessage =
        typeof block.compressMessageId === "string" &&
        block.compressMessageId.length > 0 &&
        messageIds.has(block.compressMessageId)
    const hasOnChainCoverage = onChainCoverage(block, messageIds) !== null
    if (!hasOriginMessage || !hasOnChainCoverage) {
        return {
            active: false,
            deactivatedAt: at,
            deactivatedByBlockId: undefined,
            missingOrigin: true,
        }
    }
    if (block.deactivatedByUser) {
        return {
            active: false,
            deactivatedAt: block.deactivatedAt ?? at,
            deactivatedByBlockId: block.deactivatedByBlockId,
            missingOrigin: false,
        }
    }
    return {
        active: true,
        deactivatedAt: undefined,
        deactivatedByBlockId: undefined,
        missingOrigin: false,
    }
}

export function rebuildCompressionBlockIndexes(
    messagesState: PruneMessagesState,
    tokenCounts: ReadonlyMap<string, number>,
): void {
    const blocks = [...messagesState.blocksById.values()]
    for (const [messageId, tokenCount] of tokenCounts) {
        const allBlockIds = blocks
            .filter((block) => block.effectiveMessageIds.includes(messageId))
            .map((block) => block.blockId)
            .sort((a, b) => a - b)
        if (!allBlockIds.length) {
            messagesState.byMessageId.delete(messageId)
            continue
        }
        messagesState.byMessageId.set(messageId, {
            tokenCount,
            allBlockIds,
            activeBlockIds: allBlockIds.filter((id) => messagesState.blocksById.get(id)?.active),
        })
    }
    messagesState.activeBlockIds = new Set(
        blocks.filter((block) => block.active).map((block) => block.blockId),
    )
    messagesState.activeByAnchorMessageId = new Map(
        blocks
            .filter((block) => block.active)
            .map((block) => [block.anchorMessageId, block.blockId]),
    )
}

export const syncCompressionBlocks = (
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
): void => {
    syncCompressionMessageBlocks(
        state.prune.messages,
        logger,
        messages,
        state.housekeepingHistory.map(housekeepingHistoryEntry),
    )
}

export function syncCompressionMessageBlocks(
    messagesState: PruneMessagesState,
    logger: Logger,
    messages: WithParts[],
    history: readonly HousekeepingHistoryEntry[] = [],
): void {
    if (!messagesState?.blocksById?.size) {
        return
    }

    const messageIds = new Set(messages.map((msg) => msg.info.id))
    const previousActiveBlockIds = new Set<number>(
        Array.from(messagesState.blocksById.values())
            .filter((block) => block.active)
            .map((block) => block.blockId),
    )

    messagesState.activeBlockIds.clear()
    messagesState.activeByAnchorMessageId.clear()

    const now = Date.now()
    const missingOriginBlockIds: number[] = []
    const orderedBlocks = Array.from(messagesState.blocksById.values()).sort(sortBlocksByCreation)

    for (const block of orderedBlocks) {
        const activity = resolveCompressionBlockActivity(block, messageIds, now)
        block.active = activity.active
        if (activity.missingOrigin || !block.deactivatedByUser) {
            block.deactivatedAt = activity.deactivatedAt
            block.deactivatedByBlockId = activity.deactivatedByBlockId
        } else if (block.deactivatedAt === undefined) {
            block.deactivatedAt = activity.deactivatedAt
        }
        if (activity.missingOrigin) {
            missingOriginBlockIds.push(block.blockId)
            continue
        }
        if (!block.active) continue
        messagesState.activeBlockIds.add(block.blockId)
        if (messageIds.has(block.anchorMessageId)) {
            messagesState.activeByAnchorMessageId.set(block.anchorMessageId, block.blockId)
        }
    }

    syncCompressionMessageMembership(messagesState, messages, history)

    const nextActiveBlockIds = messagesState.activeBlockIds
    let deactivatedCount = 0
    let reactivatedCount = 0

    for (const blockId of previousActiveBlockIds) {
        if (!nextActiveBlockIds.has(blockId)) {
            deactivatedCount++
        }
    }
    for (const blockId of nextActiveBlockIds) {
        if (!previousActiveBlockIds.has(blockId)) {
            reactivatedCount++
        }
    }

    if (missingOriginBlockIds.length > 0 || deactivatedCount > 0 || reactivatedCount > 0) {
        logger.info("Synced compress block state", {
            missingOriginCount: missingOriginBlockIds.length,
            deactivatedCount,
            reactivatedCount,
        })
    }
}

export const syncCompressionBlockMembership = (
    state: SessionState,
    messages: WithParts[],
): void => {
    syncCompressionMessageMembership(
        state.prune.messages,
        messages,
        state.housekeepingHistory.map(housekeepingHistoryEntry),
    )
}

export function syncCompressionMessageMembership(
    messagesState: PruneMessagesState,
    messages: WithParts[],
    history: readonly HousekeepingHistoryEntry[] = [],
): void {
    const { compressionProtected } = planHousekeepingHistory(messages, history)
    let offset = 0
    // Keep raw message identities for activity and membership. Only the fallback
    // measurement omits parts that ordinary compression cannot remove.
    const messageById = new Map(
        messages.map((message) => {
            const start = offset
            offset += message.parts.length
            return [message.info.id, { message, start }] as const
        }),
    )
    const allBlockIdMembership = new Map<string, Set<number>>()
    const activeBlockIdMembership = new Map<string, Set<number>>()
    for (const [messageId, entry] of messagesState.byMessageId) {
        const allBlockIds = Array.isArray(entry.allBlockIds)
            ? [...new Set(entry.allBlockIds.filter((id) => Number.isInteger(id) && id > 0))]
            : []

        entry.allBlockIds = allBlockIds
        entry.activeBlockIds = allBlockIds.filter((id) => messagesState.activeBlockIds.has(id))
        allBlockIdMembership.set(messageId, new Set(allBlockIds))
        activeBlockIdMembership.set(messageId, new Set(entry.activeBlockIds))
    }

    for (const blockId of messagesState.activeBlockIds) {
        const block = messagesState.blocksById.get(blockId)
        if (!block) continue
        for (const messageId of block.effectiveMessageIds) {
            const source = messageById.get(messageId)
            if (!source) continue

            const entry = messagesState.byMessageId.get(messageId)
            if (entry) {
                const allMembership = allBlockIdMembership.get(messageId)!
                const activeMembership = activeBlockIdMembership.get(messageId)!
                if (!allMembership.has(blockId)) {
                    allMembership.add(blockId)
                    entry.allBlockIds.push(blockId)
                }
                if (!activeMembership.has(blockId)) {
                    activeMembership.add(blockId)
                    entry.activeBlockIds.push(blockId)
                }
                continue
            }

            const newEntry = {
                tokenCount: countAllMessageTokens({
                    ...source.message,
                    parts: source.message.parts.filter(
                        (_, index) => !compressionProtected.has(source.start + index),
                    ),
                }),
                allBlockIds: [blockId],
                activeBlockIds: [blockId],
            }
            messagesState.byMessageId.set(messageId, newEntry)
            allBlockIdMembership.set(messageId, new Set([blockId]))
            activeBlockIdMembership.set(messageId, new Set([blockId]))
        }
    }
}
