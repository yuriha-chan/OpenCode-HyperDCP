import type { SessionState, WithParts } from "../state"
import type { Logger } from "../logger"
import { countAllMessageTokens } from "../token-utils"
import { onChainCoverage } from "./coverage"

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

export const syncCompressionBlocks = (
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
): void => {
    const messagesState = state.prune.messages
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
        const hasOriginMessage =
            typeof block.compressMessageId === "string" &&
            block.compressMessageId.length > 0 &&
            messageIds.has(block.compressMessageId)

        const hasOnChainCoverage = onChainCoverage(block, messageIds) !== null

        if (!hasOriginMessage || !hasOnChainCoverage) {
            block.active = false
            block.deactivatedAt = now
            block.deactivatedByBlockId = undefined
            missingOriginBlockIds.push(block.blockId)
            continue
        }

        if (block.deactivatedByUser) {
            block.active = false
            if (block.deactivatedAt === undefined) {
                block.deactivatedAt = now
            }
            continue
        }

        block.active = true
        block.deactivatedAt = undefined
        block.deactivatedByBlockId = undefined
        messagesState.activeBlockIds.add(block.blockId)
        if (messageIds.has(block.anchorMessageId)) {
            messagesState.activeByAnchorMessageId.set(block.anchorMessageId, block.blockId)
        }
    }

    syncCompressionBlockMembership(state, messages)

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
    const messagesState = state.prune.messages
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

    const messageById = new Map(messages.map((message) => [message.info.id, message]))
    for (const blockId of messagesState.activeBlockIds) {
        const block = messagesState.blocksById.get(blockId)
        if (!block) continue
        for (const messageId of block.effectiveMessageIds) {
            const message = messageById.get(messageId)
            if (!message) continue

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
                tokenCount: countAllMessageTokens(message),
                allBlockIds: [blockId],
                activeBlockIds: [blockId],
            }
            messagesState.byMessageId.set(messageId, newEntry)
            allBlockIdMembership.set(messageId, new Set([blockId]))
            activeBlockIdMembership.set(messageId, new Set([blockId]))
        }
    }
}
