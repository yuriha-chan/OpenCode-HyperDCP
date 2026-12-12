import type { Logger } from "../logger"
import type { SessionState, WithParts } from "../state"
import { saveSessionState } from "../state/persistence"
import { parseMemo, renderMemo } from "../memo"
import { getCurrentParams } from "../token-utils"
import type { CommandSendMessage } from "./output"
import { commandMemo, type CommandStaging } from "./staging"

export interface MemoCommandContext {
    sendMessage: CommandSendMessage
    state: SessionState
    logger: Logger
    sessionId: string
    messages: WithParts[]
    housekeeping?: CommandStaging
}

export async function handleMemoCommand(ctx: MemoCommandContext, args: string[]): Promise<void> {
    const { sendMessage, state, logger, messages, housekeeping } = ctx
    const subcommand = args[0]?.toLowerCase() || "show"
    const memo = await commandMemo(state, housekeeping)

    if (subcommand === "clear") {
        if (housekeeping) {
            housekeeping.edits.push({ kind: "replace-memo", memo: null })
        } else {
            state.memo = null
            await saveSessionState(state, logger)
        }
        const params = getCurrentParams(state, messages, logger)
        await sendMessage("Memo cleared.", params)
        return
    }

    if (subcommand === "set") {
        const content = args.slice(1).join(" ").trim()
        const parsed = parseMemo(content)
        const nextMemo = parsed.length > 0 ? parsed : null
        if (housekeeping) {
            housekeeping.edits.push({ kind: "replace-memo", memo: nextMemo })
        } else {
            state.memo = nextMemo
            await saveSessionState(state, logger)
        }
        const params = getCurrentParams(state, messages, logger)
        const msg = nextMemo
            ? `Memo set (${renderMemo(nextMemo).length} chars). Use /dcp memo show to view.`
            : "Memo cleared."
        await sendMessage(msg, params)
        return
    }

    // Default: show
    const params = getCurrentParams(state, messages, logger)
    if (!memo) {
        await sendMessage("Memo is empty. Use /dcp memo set <text> to set it.", params)
        return
    }
    await sendMessage(`[Memo]\n${renderMemo(memo)}`, params)
}
