import { tool } from "@opencode-ai/plugin"
import type { ToolContext } from "./compress/types"
import { validateSummaryVersion } from "./housekeeping/staging-block"
import { loadAndReconcileSession, runSharedHousekeepingMutation } from "./housekeeping/state"
import type { SharedOperationContext, ToolExecutionContext } from "./housekeeping/types"
import { readStagedBlock } from "./housekeeping/reads"

export interface ToggleSummaryVersionInput {
    blockId: number
    version: number
}

export const TOGGLE_SUMMARY_VERSION_DESCRIPTION = `Switch the active summary version of a compressed block.

Use after calling fetch_summary_versions to inspect available versions, then call this tool to switch.
Version 0 disables the summary (block content is no longer summarized in context).
Version 1 is the original summary produced at compression time.
Versions 2+ are rewrite summaries produced via rewrite_summary or edit_summary.

Requires /dcp autotoggle on to be enabled in the session.

THE FORMAT
{
  blockId: number,    // Block ID to toggle (e.g. 3)
  version: number     // Target version: 0=disabled, 1=original, 2+=rewrite
}`

function versionLabel(idx: number): string {
    if (idx === 0) return "disabled"
    return `v${idx}`
}

export async function toggleSummaryVersion(
    ctx: SharedOperationContext,
    toolContext: ToolExecutionContext,
    input: ToggleSummaryVersionInput,
): Promise<string> {
    return runSharedHousekeepingMutation(
        ctx,
        toolContext,
        "toggle_summary_version",
        input,
        async (operationCtx, entry, staging) => {
            if (!operationCtx.state.autotoggle) {
                throw new Error(
                    "Autotoggle is disabled. Run /dcp autotoggle on to allow the LLM to toggle summary versions.",
                )
            }

            const working = await readStagedBlock(entry, staging, input.blockId)
            if (!working) {
                throw new Error(
                    `Block ${input.blockId} not found. Use fetch_summary_versions to inspect blocks.`,
                )
            }

            const newIndex = validateSummaryVersion(
                working.block,
                input.version,
                working.pendingDocument,
            )

            return {
                result: `Block #${working.block.blockId} summary set to ${versionLabel(newIndex)}.`,
                edits: [{ kind: "select-version", blockId: input.blockId, version: input.version }],
            }
        },
    )
}

export function createToggleSummaryVersionTool(ctx: ToolContext): ReturnType<typeof tool> {
    return tool({
        description: TOGGLE_SUMMARY_VERSION_DESCRIPTION,
        args: {
            blockId: tool.schema
                .number()
                .describe("Block ID whose summary version to switch (e.g. 3)"),
            version: tool.schema
                .number()
                .describe("Target version: 0=disabled, 1=original, 2+=rewrite"),
        },
        async execute(args, toolCtx) {
            return toggleSummaryVersion(
                {
                    ...ctx,
                    refreshSession: (sessionID) => loadAndReconcileSession(ctx, sessionID),
                },
                toolCtx,
                args as ToggleSummaryVersionInput,
            )
        },
    })
}
