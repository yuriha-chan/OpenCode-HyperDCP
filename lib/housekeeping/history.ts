import type { SessionState, WithParts } from "../state"
import type { HousekeepingEpisode } from "./episodes"
import { housekeepingHistoryEntry, reconcileHousekeepingEpisodes } from "./episodes"
import { createHousekeepingRepository } from "./repository"
import { LEAVE_QUALIFYING_OPERATIONS } from "./types"

export const HOUSEKEEPING_ENTRY_WITH_COMPRESSION =
    "Housekeeping finished. Tool calls during housekeeping are removed from history. Missing tool calls in history is expected."
export const HOUSEKEEPING_ENTRY_WITHOUT_COMPRESSION =
    "Housekeeping finished. Tool calls during housekeeping are removed from history. No compression is done because of error or model decision. Do not retry housekeeping."

export interface HousekeepingHistoryEntry {
    id: string
    sessionId: string
    entryMessageId: string
    entryCallId: string
    sourceMessageIds: string[]
    operationRecords: Array<{ messageId: string; callId: string; tool: string }>
    completed?: { leaveMessageId: string; leaveCallId: string; receipt: string }
}

const HOUSEKEEPING_TOOL_NAMES = new Set([
    "enter_housekeeping",
    "leave_housekeeping",
    "compress",
    "edit_memo",
    "rewrite_summary",
    "toggle_summary_version",
    "expand_block",
    "edit_summary",
    "append_summary",
    "read_memo",
    "fetch_summary_versions",
    "recall_compressed",
])

const OPERATION_CATEGORIES = new Map<string, string>([
    ["compress", "compression"],
    ["toggle_summary_version", "summary toggle"],
    ["command:toggle", "summary toggle"],
    ["edit_memo", "memo edit"],
    ["command:memo", "memo edit"],
    ["command:memo-file", "memo edit"],
    ["edit_summary", "summary edit"],
    ["append_summary", "summary edit"],
    ["rewrite_summary", "summary edit"],
    ["command:edit", "summary edit"],
    ["command:edit-file", "summary edit"],
    ["expand_block", "expansion"],
    ["command:decompress", "expansion"],
    ["command:recompress", "recompression"],
    ["command:sweep", "sweep"],
])

const OPERATION_CATEGORY_ORDER = [
    "compression",
    "summary toggle",
    "memo edit",
    "summary edit",
    "expansion",
    "recompression",
    "sweep",
] as const

function formatOperationCounts(transaction: HousekeepingHistoryEntry): string {
    const counts = new Map<string, number>()
    for (const operation of transaction.operationRecords) {
        const category = OPERATION_CATEGORIES.get(operation.tool)
        if (category) counts.set(category, (counts.get(category) ?? 0) + 1)
    }
    const summary = OPERATION_CATEGORY_ORDER.flatMap((category) => {
        const count = counts.get(category) ?? 0
        if (!count) return []
        return [`${count} ${category}${count === 1 ? "" : "s"}`]
    }).join(", ")
    const finish = transaction.operationRecords.some((operation) =>
        LEAVE_QUALIFYING_OPERATIONS.has(operation.tool),
    )
        ? HOUSEKEEPING_ENTRY_WITH_COMPRESSION
        : HOUSEKEEPING_ENTRY_WITHOUT_COMPRESSION
    return `${summary ? `${summary}. ` : ""}${finish}`
}

export function captureEligibleSourceMessages(
    messages: WithParts[],
    entryMessageId: string,
    entryCallId: string,
    transactions: HousekeepingHistoryEntry[],
): string[] {
    const projected = projectHousekeepingHistory(messages, transactions)
    const sourceMessageIds: string[] = []
    const seen = new Set<string>()
    for (const message of projected) {
        if (!seen.has(message.info.id)) {
            seen.add(message.info.id)
            sourceMessageIds.push(message.info.id)
        }
        const containsEntry = message.parts.some(
            (part) => part.type === "tool" && part.callID === entryCallId,
        )
        if (message.info.id === entryMessageId && containsEntry) return sourceMessageIds
    }
    return sourceMessageIds
}

export function projectEligibleSourceMessages(
    messages: WithParts[],
    transaction: Pick<HousekeepingHistoryEntry, "sourceMessageIds">,
): WithParts[] {
    const allowed = new Set(transaction.sourceMessageIds)
    return messages.flatMap((message) => {
        if (!allowed.has(message.info.id)) return []
        const parts: WithParts["parts"] = []
        for (const part of message.parts) {
            if (part.type === "tool" && isHousekeepingToolName(part.tool)) continue
            if (part.type === "text" || part.type === "reasoning") {
                const text = part.text
                    .replace(/\n?<dcp-message-id\b[^>]*>[\s\S]*?<\/dcp-message-id>/g, "")
                    .trimEnd()
                if (text) parts.push({ ...part, text })
            } else {
                parts.push(part)
            }
        }
        return parts.length ? [{ ...message, parts }] : []
    })
}

export interface ProjectionPart {
    messageId: string
    messageIndex: number
    callId?: string
}

function markHiddenInclusive(difference: Int32Array, start: number, end: number): void {
    if (end < start) return
    difference[start] += 1
    difference[end + 1] -= 1
}

function maskingSegments(
    difference: Int32Array,
    start: number,
    end: number,
    retained: ReadonlySet<number>,
): void {
    let segmentStart = start
    for (const position of [...retained].sort((left, right) => left - right)) {
        if (position < start || position > end) continue
        if (position > segmentStart) markHiddenInclusive(difference, segmentStart, position - 1)
        segmentStart = position + 1
    }
    markHiddenInclusive(difference, segmentStart, end)
}

export function planHousekeepingProjection(
    parts: readonly ProjectionPart[],
    transactions: readonly HousekeepingHistoryEntry[],
    messageIds: readonly string[],
    messageEnds: readonly number[],
) {
    const hidden = new Int32Array(parts.length + 1)
    const boundaryEdits = new Map<number, { output: string; title: string }>()
    // Housekeeping visibility and compression protection are independent:
    // ordinary siblings remain visible, but only recorded lifecycle parts are protected.
    const compressionProtected = new Set<number>()
    const callPositions = new Map<string, Map<string, number[]>>()
    for (const [position, part] of parts.entries()) {
        if (part.callId === undefined) continue
        let calls = callPositions.get(part.messageId)
        if (!calls) {
            calls = new Map()
            callPositions.set(part.messageId, calls)
        }
        const positions = calls.get(part.callId)
        if (positions) positions.push(position)
        else calls.set(part.callId, [position])
    }
    const matchingPositions = (messageId: string, callId: string): number[] =>
        callPositions.get(messageId)?.get(callId) ?? []
    const endOfMessage = (position: number): number => messageEnds[parts[position].messageIndex]

    for (const transaction of transactions) {
        const entryPositions = matchingPositions(
            transaction.entryMessageId,
            transaction.entryCallId,
        )
        const entryPosition = entryPositions.at(-1)
        const leavePositions = transaction.completed
            ? matchingPositions(
                  transaction.completed.leaveMessageId,
                  transaction.completed.leaveCallId,
              )
            : []
        const leavePosition = leavePositions.at(-1)
        for (const position of [...entryPositions, ...leavePositions]) {
            compressionProtected.add(position)
        }
        if (transaction.completed) {
            const output = formatOperationCounts(transaction)
            for (const current of entryPositions) {
                boundaryEdits.set(current, {
                    output,
                    title: "Housekeeping entry",
                })
            }
            for (const current of leavePositions) {
                boundaryEdits.set(current, {
                    output: transaction.completed.receipt,
                    title: "Housekeeping receipt",
                })
            }
        }
        if (!transaction.completed && entryPosition !== undefined) continue

        let start: number | undefined
        if (entryPosition !== undefined) {
            start = endOfMessage(entryPosition)
        } else {
            const sourceIds = new Set(transaction.sourceMessageIds)
            let sourceIndex = -1
            messageIds.forEach((messageId, index) => {
                if (sourceIds.has(messageId)) sourceIndex = index
            })
            if (sourceIndex >= 0) start = messageEnds[sourceIndex]
        }
        if (start === undefined) continue

        if (leavePosition !== undefined) {
            const leaveMessageIndex = parts[leavePosition].messageIndex
            const retained = new Set(
                leavePositions.filter(
                    (position) => parts[position].messageIndex === leaveMessageIndex,
                ),
            )
            maskingSegments(hidden, start + 1, endOfMessage(leavePosition), retained)
            continue
        }

        let operationMaximum: number | undefined
        for (const operation of transaction.operationRecords) {
            for (const current of matchingPositions(operation.messageId, operation.callId)) {
                if (operationMaximum === undefined || current > operationMaximum) {
                    operationMaximum = current
                }
            }
        }
        if (operationMaximum !== undefined) {
            markHiddenInclusive(hidden, start + 1, operationMaximum - 1)
        }
    }
    let hiddenDepth = 0
    for (let position = 0; position < parts.length; position++) {
        hiddenDepth += hidden[position]
        hidden[position] = hiddenDepth
    }
    return { hidden, boundaryEdits, compressionProtected }
}

export function planHousekeepingHistory(
    messages: readonly WithParts[],
    transactions: readonly HousekeepingHistoryEntry[],
) {
    const parts: ProjectionPart[] = []
    const messageIds: string[] = []
    const messageEnds: number[] = []
    messages.forEach((message, messageIndex) => {
        messageIds.push(message.info.id)
        for (const part of message.parts) {
            parts.push({
                messageId: message.info.id,
                messageIndex,
                callId: part.type === "tool" ? part.callID : undefined,
            })
        }
        messageEnds.push(parts.length - 1)
    })
    return planHousekeepingProjection(parts, transactions, messageIds, messageEnds)
}

export function projectHousekeepingHistory(
    messages: WithParts[],
    transactions: HousekeepingHistoryEntry[],
): WithParts[] {
    const { hidden, boundaryEdits } = planHousekeepingHistory(messages, transactions)
    let position = 0
    const result: WithParts[] = []
    for (const message of messages) {
        const parts = message.parts.flatMap((part) => {
            const current = position++
            if (hidden[current] > 0) return []
            const edit = boundaryEdits.get(current)
            if (edit && part.type === "tool" && part.state.status === "completed") {
                return [
                    { ...part, state: { ...part.state, output: edit.output, title: edit.title } },
                ]
            }
            return [part]
        })
        if (parts.length) result.push({ ...message, parts })
    }
    return result
}

export function eligibleConversationMessages(
    messages: WithParts[],
    episodes: readonly HousekeepingEpisode[],
): WithParts[] {
    const transactions = episodes.map(housekeepingHistoryEntry)
    const projected = projectHousekeepingHistory(messages, transactions)
    const callIds = new Set(
        transactions.flatMap((transaction) => [
            transaction.entryCallId,
            ...(transaction.completed ? [transaction.completed.leaveCallId] : []),
        ]),
    )
    return projected.flatMap((message) => {
        const parts = message.parts.filter(
            (part) =>
                part.type !== "tool" ||
                (!callIds.has(part.callID) && !isHousekeepingToolName(part.tool)),
        )
        return parts.length ? [{ ...message, parts }] : []
    })
}

export function isHousekeepingToolName(name: string): boolean {
    return (
        HOUSEKEEPING_TOOL_NAMES.has(name) ||
        (name.startsWith("functions.") &&
            HOUSEKEEPING_TOOL_NAMES.has(name.slice("functions.".length)))
    )
}

export async function reconcileHousekeepingHistory(
    state: SessionState,
    messages: WithParts[],
): Promise<boolean> {
    const reconciliation = await reconcileHousekeepingEpisodes(
        state,
        state.housekeepingHistory,
        state.housekeeping,
        messages,
        createHousekeepingRepository(),
    )
    if (!reconciliation.changed) return false
    Object.assign(state, reconciliation.state)
    state.housekeeping = reconciliation.workspace
    state.housekeepingHistory = reconciliation.history
    return true
}
