import type { Memo } from "../memo"
import type { CompressionBlock, PruneMessagesState, SessionState } from "../state"
import { readCompressionMessages } from "../housekeeping/compression"
import { readStagedMemo, stagedEdits } from "../housekeeping/reads"
import type { HousekeepingEntry } from "../housekeeping/repository"
import type { HousekeepingEdit, HousekeepingStaging } from "../housekeeping/staging"

export interface CommandStaging {
    entry: HousekeepingEntry
    staging: HousekeepingStaging
    edits: HousekeepingEdit[]
}

export async function commandCompressionMessages(
    state: SessionState,
    housekeeping?: CommandStaging,
): Promise<PruneMessagesState> {
    if (!housekeeping) return state.prune.messages
    const { messages } = await readCompressionMessages(
        state.prune.messages,
        state.stats.pruneTokenCounter,
        housekeeping.entry.blocks,
        stagedEdits(housekeeping.staging),
    )
    return messages
}

export async function commandMemo(
    state: SessionState,
    housekeeping?: CommandStaging,
): Promise<Memo | null> {
    if (!housekeeping) return state.memo
    return readStagedMemo(housekeeping.entry, housekeeping.staging)
}

export function commandPruneTokenCounter(
    state: SessionState,
    housekeeping?: CommandStaging,
): number {
    if (!housekeeping) return state.stats.pruneTokenCounter
    let counter = state.stats.pruneTokenCounter
    for (const edit of stagedEdits(housekeeping.staging)) {
        if (edit.kind === "create-block" || edit.kind === "prune-tools") counter = 0
    }
    return counter
}

export function commandTotalPruneTokens(
    state: SessionState,
    housekeeping?: CommandStaging,
): number {
    if (!housekeeping) return state.stats.totalPruneTokens
    let total = state.stats.totalPruneTokens
    for (const edit of stagedEdits(housekeeping.staging)) {
        if (edit.kind === "create-block" || edit.kind === "prune-tools") total += edit.pruneTokens
        else if (edit.kind === "change-compression-savings") total += edit.tokens
    }
    return total
}

export function commandPrunedTools(
    state: SessionState,
    housekeeping?: CommandStaging,
): Map<string, number> {
    if (!housekeeping) return state.prune.tools
    const tools = new Map(state.prune.tools)
    for (const edit of stagedEdits(housekeeping.staging)) {
        if (edit.kind !== "prune-tools") continue
        for (const tool of edit.tools) tools.set(tool.callId, tool.tokenCount)
    }
    return tools
}

export function appendResolvedActivationEdits(
    housekeeping: CommandStaging,
    blocks: Iterable<CompressionBlock>,
): void {
    for (const block of blocks) {
        housekeeping.edits.push({
            kind: "set-activation",
            blockId: block.blockId,
            active: block.active,
            deactivatedByUser: block.deactivatedByUser,
            ...(block.deactivatedAt !== undefined ? { deactivatedAt: block.deactivatedAt } : {}),
            ...(block.deactivatedByBlockId !== undefined
                ? { deactivatedByBlockId: block.deactivatedByBlockId }
                : {}),
        })
    }
}
