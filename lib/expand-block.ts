import { tool } from "@opencode-ai/plugin"
import type { ToolContext } from "./compress/types"
import type { SessionState } from "./state"
import { formatMessageRef, parseBoundaryId } from "./message-ids"
import { loadAndReconcileSession, runSharedHousekeepingMutation } from "./housekeeping/state"
import { activeHousekeepingEpisode } from "./housekeeping/state"
import type { SharedOperationContext, ToolExecutionContext } from "./housekeeping/types"
import { readSummaryDocument, materializeSummaryDocument } from "./housekeeping/staging-block"
import { readStagedBlock, readStagedBlocks } from "./housekeeping/reads"

function activeSummaryText(block: {
    summary: string
    summaryVersions: string[]
    activeVersionIndex: number
    pendingEditBuffer?: string
}): string {
    return readSummaryDocument(block, block.pendingEditBuffer)
}

export function materializePendingSummary(block: {
    summaryVersions: string[]
    activeVersionIndex: number
    pendingEditBuffer?: string
    pendingExpandedMessageIds?: string[]
    effectiveMessageIds: string[]
}): void {
    materializeSummaryDocument(block, block.pendingEditBuffer)
    for (const messageId of block.pendingExpandedMessageIds ?? []) {
        if (!block.effectiveMessageIds.includes(messageId))
            block.effectiveMessageIds.push(messageId)
    }
    block.pendingExpandedMessageIds = undefined
    block.pendingEditBuffer = undefined
}

export const EXPAND_BLOCK_DESCRIPTION = `Extend a compressed block's message range to include newer messages.

Use this tool when you want to widen an existing block's coverage without rewriting its summary. Later, use edit_summary or append_summary to update the text.

THE FORMAT
{
  blockId: number,
  endId: string   // message ref (e.g. "m0100") for the new end boundary
}`

export interface ExpandBlockInput {
    blockId: number
    endId: string
}

export async function expandBlock(
    ctx: SharedOperationContext,
    toolContext: ToolExecutionContext,
    input: ExpandBlockInput,
): Promise<string> {
    return runSharedHousekeepingMutation(
        ctx,
        toolContext,
        "expand_block",
        input,
        async (operationCtx, entry, staging) => {
            const blocks = await readStagedBlocks(entry, staging)
            const target = blocks.get(input.blockId)
            if (!target) throw new Error(`Block ${input.blockId} not found.`)
            const block = target.block

            const parsed = parseBoundaryId(input.endId)
            if (!parsed || parsed.kind !== "message") {
                throw new Error(
                    `Invalid boundary reference: ${input.endId}. Use message refs like m0100.`,
                )
            }

            const rawId = operationCtx.state.messageIds.byRef.get(parsed.ref)
            if (!rawId) throw new Error(`Message ${parsed.ref} not found in current context.`)
            const eligibleSourceIds = new Set(
                activeHousekeepingEpisode(operationCtx.state).sourceMessageIds,
            )
            if (!eligibleSourceIds.has(rawId)) {
                throw new Error(
                    `Message ${parsed.ref} is not eligible in this housekeeping transaction.`,
                )
            }

            const previousParsed =
                typeof block.endId === "string" ? parseBoundaryId(block.endId) : null
            const lowerBound =
                previousParsed && previousParsed.kind === "message"
                    ? previousParsed.index
                    : parsed.index
            const coveredRawIds: string[] = []
            for (let index = lowerBound; index <= parsed.index; index++) {
                const messageId = operationCtx.state.messageIds.byRef.get(formatMessageRef(index))
                if (
                    messageId &&
                    eligibleSourceIds.has(messageId) &&
                    !coveredRawIds.includes(messageId)
                ) {
                    coveredRawIds.push(messageId)
                }
            }
            if (!coveredRawIds.includes(rawId)) {
                coveredRawIds.push(rawId)
            }

            const newlyCoveredRawIds = coveredRawIds.filter(
                (messageId) => !block.effectiveMessageIds.includes(messageId),
            )

            // Check overlap with other active blocks
            for (const [id, other] of blocks) {
                if (id === input.blockId || !other.block.active) continue
                for (const msgId of newlyCoveredRawIds) {
                    if (other.block.effectiveMessageIds.includes(msgId)) {
                        throw new Error(
                            `Expanded range ${block.startId} → ${input.endId} overlaps with active block ${id}. ` +
                                `Expand block ${id} instead, or decompress it first.`,
                        )
                    }
                }
            }

            return {
                result: `Expanded block ${input.blockId} range to ${parsed.ref}. Use edit_summary or append_summary to update its summary. Complete all intended compression and edits across every affected block before calling leave_housekeeping once for the whole maintenance pass.`,
                edits: [
                    {
                        kind: "expand-coverage",
                        blockId: input.blockId,
                        endId: parsed.ref,
                        messageIds: newlyCoveredRawIds,
                    },
                ],
            }
        },
    )
}

export function createExpandBlockTool(ctx: ToolContext): ReturnType<typeof tool> {
    return tool({
        description: EXPAND_BLOCK_DESCRIPTION,
        args: {
            blockId: tool.schema.number().describe("Block ID to expand (e.g. 1)"),
            endId: tool.schema.string().describe("Message ref for new end boundary (e.g. 'm0100')"),
        },
        async execute(args, toolCtx) {
            return expandBlock(
                {
                    ...ctx,
                    refreshSession: (sessionID) => loadAndReconcileSession(ctx, sessionID),
                },
                toolCtx,
                args as ExpandBlockInput,
            )
        },
    })
}

export const EDIT_SUMMARY_DESCRIPTION = `Replace text in a block's summary editing buffer.

If no buffer is active, the current summary version is loaded as the starting buffer. Keep editing this and other affected blocks until the whole maintenance pass is complete; only then call leave_housekeeping to publish all accumulated changes together.
Keep oldString short (typically 2-3 lines). Match only the surgical fragment to replace.

THE FORMAT
{
  blockId: number,
  oldString: string,        // Text to find and replace
  newString: string,        // Replacement text (must differ from old)
  replaceAll?: boolean      // Replace all occurrences (default: first only)
}`

export interface EditSummaryInput {
    blockId: number
    oldString: string
    newString: string
    replaceAll?: boolean
}

export async function editSummary(
    ctx: SharedOperationContext,
    toolContext: ToolExecutionContext,
    input: EditSummaryInput,
): Promise<string> {
    return runSharedHousekeepingMutation(
        ctx,
        toolContext,
        "edit_summary",
        input,
        async (_operationCtx, entry, staging) => {
            const working = await readStagedBlock(entry, staging, input.blockId)
            if (!working) throw new Error(`Block ${input.blockId} not found.`)

            const current = working.document
            if (input.oldString === input.newString) {
                throw new Error("oldString and newString must differ")
            }

            let replaced: string
            if (input.replaceAll) {
                if (!current.includes(input.oldString)) {
                    throw new Error(`Old string not found in buffer.`)
                }
                replaced = current.split(input.oldString).join(input.newString)
            } else {
                const idx = current.indexOf(input.oldString)
                if (idx === -1) throw new Error(`Old string not found in buffer.`)
                replaced =
                    current.slice(0, idx) +
                    input.newString +
                    current.slice(idx + input.oldString.length)
            }

            return {
                result: `Edited summary for block ${input.blockId}. Buffer updated and staged. Complete all remaining compression and summary edits across affected blocks before calling leave_housekeeping once for the whole maintenance pass.`,
                edits: [{ kind: "replace-summary", blockId: input.blockId, document: replaced }],
            }
        },
    )
}

export function createEditSummaryTool(ctx: ToolContext): ReturnType<typeof tool> {
    return tool({
        description: EDIT_SUMMARY_DESCRIPTION,
        args: {
            blockId: tool.schema.number().describe("Block ID to edit (e.g. 1)"),
            oldString: tool.schema
                .string()
                .describe("Text to find and replace (typically 2-3 lines)"),
            newString: tool.schema.string().describe("Replacement text"),
            replaceAll: tool.schema.boolean().describe("Replace all occurrences (default false)"),
        },
        async execute(args, toolCtx) {
            return editSummary(
                {
                    ...ctx,
                    refreshSession: (sessionID) => loadAndReconcileSession(ctx, sessionID),
                },
                toolCtx,
                args as EditSummaryInput,
            )
        },
    })
}

export const APPEND_SUMMARY_DESCRIPTION = `Append text to a block's summary editing buffer.

THE FORMAT
{
  blockId: number,
  text: string   // Text to append to the current buffer
}`

export interface AppendSummaryInput {
    blockId: number
    text: string
}

export async function appendSummary(
    ctx: SharedOperationContext,
    toolContext: ToolExecutionContext,
    input: AppendSummaryInput,
): Promise<string> {
    return runSharedHousekeepingMutation(
        ctx,
        toolContext,
        "append_summary",
        input,
        async (_operationCtx, entry, staging) => {
            const working = await readStagedBlock(entry, staging, input.blockId)
            if (!working) throw new Error(`Block ${input.blockId} not found.`)

            return {
                result: `Appended to summary for block ${input.blockId}; changes are staged. Complete all remaining compression and summary edits across affected blocks before calling leave_housekeeping once for the whole maintenance pass.`,
                edits: [{ kind: "append-summary", blockId: input.blockId, text: input.text }],
            }
        },
    )
}

export function createAppendSummaryTool(ctx: ToolContext): ReturnType<typeof tool> {
    return tool({
        description: APPEND_SUMMARY_DESCRIPTION,
        args: {
            blockId: tool.schema.number().describe("Block ID (e.g. 1)"),
            text: tool.schema.string().describe("Text to append"),
        },
        async execute(args, toolCtx) {
            return appendSummary(
                {
                    ...ctx,
                    refreshSession: (sessionID) => loadAndReconcileSession(ctx, sessionID),
                },
                toolCtx,
                args as AppendSummaryInput,
            )
        },
    })
}

export function finalizePendingBuffers(state: Pick<SessionState, "prune">): void {
    for (const block of state.prune.messages.blocksById.values()) materializePendingSummary(block)
}
