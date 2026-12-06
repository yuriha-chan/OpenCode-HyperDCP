import { tool } from "@opencode-ai/plugin"
import type { CompressionOperationContext, ToolContext } from "./types"
import { countTokens } from "../token-utils"
import { RANGE_FORMAT_EXTENSION } from "../prompts/extensions/tool"
import {
    assertCompressionManualMode,
    compressionOperationContext,
    prepareCompressionMessages,
    type NotificationEntry,
} from "./pipeline"
import {
    appendProtectedPromptInfo,
    appendProtectedTools,
    appendProtectedUserMessages,
} from "./protected-content"
import { resolveRanges, validateArgs, validateNonOverlapping } from "./range-utils"
import {
    COMPRESSED_BLOCK_HEADER,
    allocateBlockId,
    allocateRunId,
    applyCompressionCreationMessages,
    resolveCompressionCreation,
    wrapCompressedSummary,
} from "./state"
import type { CompressRangeToolArgs } from "./types"
import { activeHousekeepingEpisode, runSharedHousekeepingMutation } from "../housekeeping/state"
import type { ToolExecutionContext } from "../housekeeping/types"
import type { PromptStore } from "../prompts/store"
import { readCompressionMessages } from "../housekeeping/compression"
import type { HousekeepingEdit } from "../housekeeping/staging"

function buildSchema() {
    return {
        topic: tool.schema
            .string()
            .describe("Short label (3-5 words) for display - e.g., 'Auth System Exploration'"),
        content: tool.schema
            .array(
                tool.schema.object({
                    startId: tool.schema
                        .string()
                        .describe(
                            "Message or block ID marking the beginning of range (e.g. m0001, b2)",
                        ),
                    endId: tool.schema
                        .string()
                        .describe("Message or block ID marking the end of range (e.g. m0012, b5)"),
                    summary: tool.schema
                        .string()
                        .describe("Complete technical summary replacing all content in range"),
                }),
            )
            .describe(
                "One or more ranges to compress, each with start/end boundaries and a summary",
            ),
    }
}

export function renderCompressRangeDescription(prompts: PromptStore): string {
    prompts.reload()
    return prompts.getRuntimePrompts().compressRange + RANGE_FORMAT_EXTENSION
}

export function createCompressRangeTool(ctx: ToolContext): ReturnType<typeof tool> {
    return tool({
        description: renderCompressRangeDescription(ctx.prompts),
        args: buildSchema(),
        async execute(args, toolCtx) {
            return compressRanges(compressionOperationContext(ctx, toolCtx), toolCtx, args)
        },
    })
}

export async function compressRanges(
    ctx: CompressionOperationContext,
    toolCtx: ToolExecutionContext,
    input: CompressRangeToolArgs,
): Promise<string> {
    return runSharedHousekeepingMutation(
        ctx,
        toolCtx,
        "compress",
        input,
        async (realCtx, entry, staging) => {
            validateArgs(input)
            const callId =
                typeof (toolCtx as unknown as { callID?: unknown }).callID === "string"
                    ? (toolCtx as unknown as { callID: string }).callID
                    : undefined
            assertCompressionManualMode(realCtx.state)
            await realCtx.reportCompressionStart(`Compress Range: ${input.topic}`)

            const edits = [
                ...staging.entryEdits,
                ...staging.operations.flatMap((operation) => operation.edits),
            ]
            const { messages, pruneTokenCounter } = await readCompressionMessages(
                realCtx.state.prune.messages,
                realCtx.state.stats.pruneTokenCounter,
                entry.blocks,
                edits,
            )
            let counter = pruneTokenCounter

            const { searchContext } = prepareCompressionMessages(
                realCtx,
                await realCtx.fetchMessages(toolCtx.sessionID),
                {
                    blocks: messages.blocksById,
                    sourceMessageIds: activeHousekeepingEpisode(realCtx.state).sourceMessageIds,
                },
            )
            const resolvedPlans = resolveRanges(
                input,
                searchContext,
                realCtx.state.messageIds.byRef,
            )
            validateNonOverlapping(resolvedPlans)

            // Reject small ranges — compressing under minCompressTokens is not worth the overhead
            const minTokens = realCtx.config.compress.minCompressTokens
            if (minTokens > 0) {
                for (const plan of resolvedPlans) {
                    let totalTokens = 0
                    for (const count of plan.selection.messageTokenById.values()) {
                        totalTokens += count
                    }
                    if (totalTokens < minTokens) {
                        throw new Error(
                            `Range is only ${totalTokens} tokens. Compressing a small fragment ` +
                                `does not help save context. Organize with meaningful granularity — ` +
                                `keep as is or expand adjacent blocks.`,
                        )
                    }
                }
            }

            const reportEntries: NotificationEntry[] = []
            const semanticEdits: HousekeepingEdit[] = []
            const preparedPlans: Array<{
                entry: (typeof resolvedPlans)[number]["entry"]
                selection: (typeof resolvedPlans)[number]["selection"]
                anchorMessageId: string
                finalSummary: string
            }> = []
            let totalCompressedMessages = 0

            for (const plan of resolvedPlans) {
                const summaryWithUsers = appendProtectedUserMessages(
                    plan.entry.summary,
                    plan.selection,
                    searchContext,
                    messages,
                    realCtx.config.compress.protectUserMessages,
                )

                const summaryWithPromptInfo = appendProtectedPromptInfo(
                    summaryWithUsers,
                    plan.selection,
                    searchContext,
                    messages,
                    realCtx.config.compress.protectTags,
                )

                const summaryWithTools = await appendProtectedTools(
                    messages,
                    summaryWithPromptInfo,
                    plan.selection,
                    searchContext,
                    realCtx.config.compress.protectedTools,
                    realCtx.config.protectedFilePatterns,
                )

                preparedPlans.push({
                    entry: plan.entry,
                    selection: plan.selection,
                    anchorMessageId: plan.anchorMessageId,
                    finalSummary: summaryWithTools,
                })
            }

            const runId = allocateRunId(messages)

            for (const preparedPlan of preparedPlans) {
                const blockId = allocateBlockId(messages)
                const storedSummary = wrapCompressedSummary(
                    blockId,
                    preparedPlan.finalSummary,
                    `${preparedPlan.entry.startId}-${preparedPlan.entry.endId}`,
                )
                const summaryTokens = countTokens(storedSummary)
                const consumedBlockIds = [
                    preparedPlan.selection.startReference,
                    preparedPlan.selection.endReference,
                ]
                    .filter((reference) => reference.kind === "compressed-block")
                    .map((reference) => reference.blockId!)
                    .filter((blockId, index, list) => list.indexOf(blockId) === index)

                const creation = resolveCompressionCreation(
                    messages,
                    counter,
                    {
                        topic: input.topic,
                        batchTopic: input.topic,
                        startId: preparedPlan.entry.startId,
                        endId: preparedPlan.entry.endId,
                        mode: "range",
                        runId,
                        compressMessageId: toolCtx.messageID,
                        compressCallId: callId,
                        summaryTokens,
                    },
                    preparedPlan.selection,
                    preparedPlan.anchorMessageId,
                    blockId,
                    storedSummary,
                    consumedBlockIds,
                    Date.now(),
                )

                semanticEdits.push({ kind: "create-block", ...creation })
                const applied = applyCompressionCreationMessages(messages, creation)
                counter = 0

                totalCompressedMessages += applied.messageIds.length

                reportEntries.push({
                    blockId,
                    runId,
                    summary: preparedPlan.finalSummary,
                    summaryTokens,
                })
            }

            return {
                result: `Staged compression of ${totalCompressedMessages} messages into ${COMPRESSED_BLOCK_HEADER}.`,
                edits: semanticEdits,
                compressionReport: { entries: reportEntries, topic: input.topic },
            }
        },
    )
}
