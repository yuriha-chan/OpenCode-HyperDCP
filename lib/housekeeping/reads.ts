import type { Memo } from "../memo"
import type { SessionState } from "../state"
import { readWorkingMemo, type HousekeepingMemoEdit } from "./staging-memo"
import { readWorkingBlock, type HousekeepingBlockEdit, type WorkingBlock } from "./staging-block"
import type { HousekeepingEdit, HousekeepingStaging } from "./staging"
import {
    createHousekeepingRepository,
    type HousekeepingEntry,
    type HousekeepingRepository,
} from "./repository"

const MEMO_EDIT_KINDS: ReadonlySet<HousekeepingEdit["kind"]> = new Set([
    "edit-memo",
    "replace-memo",
    "replace-todo-status",
])

const BLOCK_EDIT_KINDS: ReadonlySet<HousekeepingEdit["kind"]> = new Set([
    "create-block",
    "append-summary",
    "replace-summary",
    "rewrite-summary",
    "replace-original-summary",
    "add-summary-version",
    "select-stored-version",
    "expand-coverage",
    "select-version",
    "set-activation",
])

function isMemoEdit(edit: HousekeepingEdit): edit is HousekeepingMemoEdit {
    return MEMO_EDIT_KINDS.has(edit.kind)
}

function isBlockEdit(edit: HousekeepingEdit): edit is HousekeepingBlockEdit {
    return BLOCK_EDIT_KINDS.has(edit.kind)
}

export function stagedEdits(staging: HousekeepingStaging): HousekeepingEdit[] {
    return [...staging.entryEdits, ...staging.operations.flatMap((operation) => operation.edits)]
}

export async function readStagedBlock(
    entry: HousekeepingEntry,
    staging: HousekeepingStaging,
    blockId: number,
): Promise<WorkingBlock | undefined> {
    const edits = stagedEdits(staging).filter(isBlockEdit)
    return readWorkingBlock(
        async () => entry.blocks.find((block) => block.blockId === blockId),
        edits,
        blockId,
    )
}

export async function readStagedBlocks(
    entry: HousekeepingEntry,
    staging: HousekeepingStaging,
): Promise<Map<number, WorkingBlock>> {
    const edits = stagedEdits(staging).filter(isBlockEdit)
    const entryBlocks = new Map(entry.blocks.map((block) => [block.blockId, block]))
    const blockIds = new Set<number>(entryBlocks.keys())
    for (const edit of edits) {
        if (edit.kind === "create-block") blockIds.add(edit.block.blockId)
    }
    const blocks = new Map<number, WorkingBlock>()
    for (const blockId of blockIds) {
        const working = await readWorkingBlock(async () => entryBlocks.get(blockId), edits, blockId)
        if (working) blocks.set(blockId, working)
    }
    return blocks
}

export async function readStagedMemo(
    entry: HousekeepingEntry,
    staging: HousekeepingStaging,
): Promise<Memo | null> {
    const edits = stagedEdits(staging).filter(isMemoEdit)
    return readWorkingMemo(async () => entry.memo, edits)
}

export async function readHousekeepingEntry(
    state: SessionState,
    repository: HousekeepingRepository = createHousekeepingRepository(),
): Promise<HousekeepingEntry> {
    const workspace = state.housekeeping
    if (!workspace)
        throw new Error("Call enter_housekeeping before making context-maintenance edits.")
    if (!state.sessionId) throw new Error("Housekeeping requires an active session.")
    return repository.readEntry(
        state.sessionId,
        workspace.reference.episodeId,
        workspace.reference.entry,
    )
}
