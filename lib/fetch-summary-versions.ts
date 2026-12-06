import { tool } from "@opencode-ai/plugin"
import type { ToolContext } from "./compress/types"
import type { SessionState } from "./state"
import type { CompressionBlock } from "./state/types"
import { loadAndReconcileSession } from "./housekeeping/state"
import { withSessionCoordinator } from "./housekeeping/coordinator"
import { readHousekeepingEntry, readStagedBlock } from "./housekeeping/reads"
import type { HousekeepingRepository } from "./housekeeping/repository"
import { summaryDocument } from "./summary-text"

export const FETCH_SUMMARY_VERSIONS_DESCRIPTION = `Fetch all summary versions for a compressed block.

Returns the original summary, every rewrite version, and the currently active version.
Use this to inspect available versions before deciding to edit, revert, or rewrite.

THE FORMAT
{
  blockId: number,
  version?: number    // Optional: return full text of this version (e.g. 1 for original, 2+ for rewrites)
}`

export interface FetchSummaryVersionsInput {
    blockId: number
    version?: number
}

interface FetchSummaryVersionsContext {
    state: SessionState
    refreshSession(sessionID: string): Promise<unknown>
    housekeepingRepository?: HousekeepingRepository
}

interface SummaryVersionView {
    block: CompressionBlock
    pendingDocument: string | undefined
}

function versionLabel(block: CompressionBlock, idx: number): string {
    if (idx < 0) return ""
    if (idx === 0) return "disabled"
    if (idx === 1) return "v1 (original)"
    return `v${idx} (rewrite)`
}

function getVersionContent(block: CompressionBlock, idx: number): string | null {
    if (idx < 0) return null
    if (idx === 0) return null
    if (idx === 1) return summaryDocument(block.summary).trim()
    const vIdx = idx - 2
    if (vIdx < block.summaryVersions.length) return summaryDocument(block.summaryVersions[vIdx])
    return null
}

function describeVersion(block: CompressionBlock, idx: number): string {
    const label = versionLabel(block, idx)
    if (idx === 0) return `${label}: not displayed`
    if (idx === 1) {
        const summary = summaryDocument(block.summary).trim()
        const preview = summary.length > 120 ? summary.slice(0, 120) + "..." : summary
        return `${label}: ${preview}`
    }
    const vIdx = idx - 2
    if (vIdx < block.summaryVersions.length) {
        const content = summaryDocument(block.summaryVersions[vIdx])
        const preview = content.length > 120 ? content.slice(0, 120) + "..." : content
        return `${label}: ${preview}`
    }
    return `${label}: (not found)`
}

export async function fetchSummaryVersions(
    context: FetchSummaryVersionsContext,
    sessionID: string,
    input: FetchSummaryVersionsInput,
): Promise<string> {
    return withSessionCoordinator(context.state, async () => {
        await context.refreshSession(sessionID)
        const workspace = context.state.housekeeping
        let view: SummaryVersionView
        if (workspace) {
            const entry = await readHousekeepingEntry(context.state, context.housekeepingRepository)
            const working = await readStagedBlock(entry, workspace.staging, input.blockId)
            if (!working) throw new Error(`Block ${input.blockId} not found.`)
            view = { block: working.block, pendingDocument: working.pendingDocument }
        } else {
            const block = context.state.prune.messages.blocksById.get(input.blockId)
            if (!block) throw new Error(`Block ${input.blockId} not found.`)
            view = { block, pendingDocument: block.pendingEditBuffer }
        }
        const { block } = view

        // If version specified, return full text of that version
        if (input.version !== undefined) {
            const content = getVersionContent(block, input.version)
            if (content === null) {
                throw new Error(`Version ${input.version} not found for block ${input.blockId}.`)
            }
            const label = versionLabel(block, input.version)
            return `Block #${block.blockId} — ${block.topic}\n${label}:\n\n${content}`
        }

        const lines: string[] = []
        lines.push(`Block #${block.blockId} — ${block.topic}`)
        lines.push(
            `Status: ${block.active ? "active" : block.deactivatedByUser ? "decompressed by user" : "inactive"}`,
        )
        lines.push(`Active version: ${versionLabel(block, block.activeVersionIndex)}`)
        lines.push("")

        // List all available versions
        const totalVersions = 1 + block.summaryVersions.length
        lines.push(`${totalVersions} version(s) available:`)
        lines.push(`  ${describeVersion(block, 1)}`)

        for (let i = 0; i < block.summaryVersions.length; i++) {
            const vIdx = i + 2
            const active = vIdx === block.activeVersionIndex ? "  ← active" : ""
            lines.push(`  ${describeVersion(block, vIdx)}${active}`)
        }

        if (view.pendingDocument !== undefined) {
            const document = summaryDocument(view.pendingDocument)
            const preview = document.length > 120 ? document.slice(0, 120) + "..." : document
            lines.push("")
            lines.push(`Pending edit buffer (${document.length} chars):`)
            lines.push(`  ${preview}`)
            lines.push(
                `  (pending changes remain staged; call leave_housekeeping only after completing and reviewing the entire maintenance pass across all affected blocks)`,
            )
        }

        return lines.join("\n")
    })
}

export function createFetchSummaryVersionsTool(ctx: ToolContext): ReturnType<typeof tool> {
    return tool({
        description: FETCH_SUMMARY_VERSIONS_DESCRIPTION,
        args: {
            blockId: tool.schema.number().describe("Block ID to inspect (e.g. 3)"),
            version: tool.schema
                .number()
                .optional()
                .describe("Optional: return full text of this version (1=original, 2+=rewrite)"),
        },
        async execute(args, toolContext) {
            const input = args as FetchSummaryVersionsInput
            return fetchSummaryVersions(
                {
                    state: ctx.state,
                    refreshSession: (sessionID) => loadAndReconcileSession(ctx, sessionID),
                    housekeepingRepository: ctx.housekeepingRepository,
                },
                toolContext.sessionID,
                input,
            )
        },
    })
}
