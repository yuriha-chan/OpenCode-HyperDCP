import { tool } from "@opencode-ai/plugin"
import type { ToolContext } from "./compress/types"
import type { SessionState } from "./state"
import { loadAndReconcileSession } from "./housekeeping/state"
import { withSessionCoordinator } from "./housekeeping/coordinator"
import { readHousekeepingEntry, readStagedMemo } from "./housekeeping/reads"
import type { HousekeepingRepository } from "./housekeeping/repository"
import { renderMemo } from "./memo"

export const READ_MEMO_DESCRIPTION = `Read the persistent memo block content.
You do not usually need to call this — the memo is visible just after the
last compressed block in the conversation. However, call this tool when
you are confused about the memo's current state to get the authoritative text.
No arguments needed — returns the full current memo text verbatim.`

interface ReadMemoContext {
    state: SessionState
    refreshSession(sessionID: string): Promise<unknown>
    housekeepingRepository?: HousekeepingRepository
}

export async function readMemo(context: ReadMemoContext, sessionID: string): Promise<string> {
    return withSessionCoordinator(context.state, async () => {
        await context.refreshSession(sessionID)
        const workspace = context.state.housekeeping
        const memo = workspace
            ? await readStagedMemo(
                  await readHousekeepingEntry(context.state, context.housekeepingRepository),
                  workspace.staging,
              )
            : context.state.memo
        if (!memo) return "(memo is empty)"
        const rendered = renderMemo(memo)
        return rendered.trim().length > 0 ? rendered : "(memo is empty)"
    })
}

export function createReadMemoTool(ctx: ToolContext): ReturnType<typeof tool> {
    return tool({
        description: READ_MEMO_DESCRIPTION,
        args: {},
        async execute(_args, toolContext) {
            return readMemo(
                {
                    state: ctx.state,
                    refreshSession: (sessionID) => loadAndReconcileSession(ctx, sessionID),
                    housekeepingRepository: ctx.housekeepingRepository,
                },
                toolContext.sessionID,
            )
        },
    })
}
