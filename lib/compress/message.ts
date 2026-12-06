import { tool } from "@opencode-ai/plugin"
import type { CompressionOperationContext, ToolContext } from "./types"
import { countTokens } from "../token-utils"
import { MESSAGE_FORMAT_EXTENSION } from "../prompts/extensions/tool"
import { formatIssues, formatResult, resolveMessages, validateArgs } from "./message-utils"
import {
    assertCompressionManualMode,
    compressionOperationContext,
    prepareCompressionMessages,
    type NotificationEntry,
} from "./pipeline"
import { appendProtectedPromptInfo, appendProtectedTools } from "./protected-content"
import {
    allocateBlockId,
    allocateRunId,
    applyCompressionCreationMessages,
    resolveCompressionCreation,
    wrapCompressedSummary,
} from "./state"
import type { CompressMessageToolArgs } from "./types"
import { activeHousekeepingEpisode, runSharedHousekeepingMutation } from "../housekeeping/state"
import type { ToolExecutionContext } from "../housekeeping/types"
import type { PromptStore } from "../prompts/store"
import { readCompressionMessages } from "../housekeeping/compression"
import type { HousekeepingEdit } from "../housekeeping/staging"

function buildSchema() {
    return {
        topic: tool.schema
            .string()
            .describe(
                "Short label (3-5 words) for the overall batch - e.g., 'Closed Research Notes'",
            ),
        content: tool.schema
            .array(
                tool.schema.object({
                    messageId: tool.schema
                        .string()
                        .describe("Raw message ID to compress (e.g. m0001)"),
                    topic: tool.schema
                        .string()
                        .describe("Short label (3-5 words) for this one message summary"),
                    summary: tool.schema
                        .string()
                        .describe("Complete technical summary replacing that one message"),
                }),
            )
            .describe("Batch of individual message summaries to create in one tool call"),
    }
}

export function renderCompressMessageDescription(prompts: PromptStore): string {
    prompts.reload()
    return prompts.getRuntimePrompts().compressMessage + MESSAGE_FORMAT_EXTENSION
}

export function createCompressMessageTool(ctx: ToolContext): ReturnType<typeof tool> {
    return tool({
        description: renderCompressMessageDescription(ctx.prompts),
        args: buildSchema(),
        async execute(args, toolCtx) {
            return compressMessages(compressionOperationContext(ctx, toolCtx), toolCtx, args)
        },
    })
}

export async function compressMessages(
    ctx: CompressionOperationContext,
    toolCtx: ToolExecutionContext,
    input: CompressMessageToolArgs,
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
            await realCtx.reportCompressionStart(`Compress Message: ${input.topic}`)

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
            const { plans, skippedIssues, skippedCount } = resolveMessages(
                input,
                searchContext,
                messages,
                realCtx.state.messageIds.byRef,
                realCtx.state.protectedRefs,
                realCtx.config,
            )

            if (plans.length === 0 && skippedCount > 0) {
                throw new Error(formatIssues(skippedIssues, skippedCount))
            }

            const reportEntries: NotificationEntry[] = []
            const semanticEdits: HousekeepingEdit[] = []

            const preparedPlans: Array<{
                plan: (typeof plans)[number]
                summaryWithTools: string
            }> = []

            for (const plan of plans) {
                const summaryWithPromptInfo = appendProtectedPromptInfo(
                    plan.entry.summary,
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
                    plan,
                    summaryWithTools,
                })
            }

            const runId = allocateRunId(messages)

            for (const { plan, summaryWithTools } of preparedPlans) {
                const blockId = allocateBlockId(messages)
                const storedSummary = wrapCompressedSummary(
                    blockId,
                    summaryWithTools,
                    plan.entry.messageId,
                )
                const summaryTokens = countTokens(storedSummary)

                const creation = resolveCompressionCreation(
                    messages,
                    counter,
                    {
                        topic: plan.entry.topic,
                        batchTopic: input.topic,
                        startId: plan.entry.messageId,
                        endId: plan.entry.messageId,
                        mode: "message",
                        runId,
                        compressMessageId: toolCtx.messageID,
                        compressCallId: callId,
                        summaryTokens,
                    },
                    plan.selection,
                    plan.anchorMessageId,
                    blockId,
                    storedSummary,
                    [],
                    Date.now(),
                )

                semanticEdits.push({ kind: "create-block", ...creation })
                applyCompressionCreationMessages(messages, creation)
                counter = 0

                reportEntries.push({
                    blockId,
                    runId,
                    summary: summaryWithTools,
                    summaryTokens,
                })
            }

            return {
                result: `Staged ${formatResult(plans.length, skippedIssues, skippedCount)}`,
                edits: semanticEdits,
                compressionReport: { entries: reportEntries, topic: input.topic },
            }
        },
    )
}
