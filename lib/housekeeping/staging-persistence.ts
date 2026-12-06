import { validateMemo, type Memo, type MemoContent, type MemoEdit } from "../memo"
import type { CompressionBlock } from "../state/types"
import type { CompressionCreation } from "../compress/types"
import { isRecord, validateCompressionBlock } from "../state/housekeeping-draft-codec"
import type {
    CompressionReport,
    HousekeepingAcceptedOperation,
    HousekeepingEdit,
    HousekeepingStaging,
} from "./staging"
import type { HousekeepingEntry } from "./repository"

function invalid(detail: string): never {
    throw new Error(detail)
}

function validatedMemo(value: unknown): Memo {
    validateMemo(value)
    return value as Memo
}

function validatedNullableMemo(value: unknown): Memo | null {
    if (value === null) return null
    return validatedMemo(value)
}

function rejectInterpretationBuffers(value: unknown): void {
    if (!isRecord(value)) return
    if (value.pendingEditBuffer !== undefined)
        invalid("Housekeeping block must not contain pendingEditBuffer.")
    if (value.pendingExpandedMessageIds !== undefined)
        invalid("Housekeeping block must not contain pendingExpandedMessageIds.")
}

function validateMemoEdit(value: unknown): MemoEdit {
    if (!isRecord(value)) invalid("Housekeeping memo edit is not an object.")
    if (value.type === "append") {
        if (!("content" in value)) invalid("Housekeeping memo append edit is missing content.")
        validateMemo([value.content])
        if (value.parent !== undefined && typeof value.parent !== "string")
            invalid("Housekeeping memo append parent is not a string.")
        if (value.after !== undefined && typeof value.after !== "string")
            invalid("Housekeeping memo append after is not a string.")
        return {
            type: "append",
            content: structuredClone(value.content) as MemoContent,
            ...(typeof value.parent === "string" ? { parent: value.parent } : {}),
            ...(typeof value.after === "string" ? { after: value.after } : {}),
        }
    }
    if (value.type === "remove") {
        if (typeof value.path !== "string")
            invalid("Housekeeping memo remove edit path is not a string.")
        return { type: "remove", path: value.path }
    }
    if (value.type === "clear") {
        if (value.path !== undefined && typeof value.path !== "string")
            invalid("Housekeeping memo clear edit path is not a string.")
        return value.path === undefined ? { type: "clear" } : { type: "clear", path: value.path }
    }
    invalid("Housekeeping memo edit type is invalid.")
}

function validateStringArray(value: unknown, label: string): string[] {
    if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string"))
        invalid(`${label} is not a string array.`)
    return value
}

export function restoreCompressionCreation(value: unknown): CompressionCreation {
    if (!isRecord(value)) invalid("Housekeeping compression creation is not an object.")
    validateCompressionBlock(value.block, "create-block")
    rejectInterpretationBuffers(value.block)
    if (!Array.isArray(value.selectedMessages))
        invalid("Housekeeping create-block selectedMessages is not an array.")
    const selectedMessages = value.selectedMessages.map((message: unknown) => {
        if (
            !isRecord(message) ||
            typeof message.messageId !== "string" ||
            typeof message.tokenCount !== "number" ||
            !Number.isFinite(message.tokenCount) ||
            message.tokenCount < 0
        )
            invalid("Housekeeping create-block selected message is invalid.")
        return { messageId: message.messageId, tokenCount: message.tokenCount }
    })
    const inheritedMessageIds = validateStringArray(
        value.inheritedMessageIds,
        "Housekeeping create-block inheritedMessageIds",
    )
    if (
        typeof value.pruneTokens !== "number" ||
        !Number.isFinite(value.pruneTokens) ||
        value.pruneTokens < 0
    )
        invalid("Housekeeping create-block pruneTokens is invalid.")
    return {
        block: structuredClone(value.block) as CompressionBlock,
        selectedMessages,
        inheritedMessageIds: [...inheritedMessageIds],
        pruneTokens: value.pruneTokens,
    }
}

function validateBlockEdit(value: Record<string, unknown>): HousekeepingEdit {
    switch (value.kind) {
        case "create-block":
            return { kind: "create-block", ...restoreCompressionCreation(value) }
        case "append-summary":
            if (typeof value.blockId !== "number")
                invalid("Housekeeping append-summary blockId is not a number.")
            if (typeof value.text !== "string")
                invalid("Housekeeping append-summary text is not a string.")
            return { kind: "append-summary", blockId: value.blockId, text: value.text }
        case "replace-summary":
        case "replace-original-summary":
        case "add-summary-version":
        case "rewrite-summary":
            if (typeof value.blockId !== "number")
                invalid(`Housekeeping ${value.kind} blockId is not a number.`)
            if (typeof value.document !== "string")
                invalid(`Housekeeping ${value.kind} document is not a string.`)
            return {
                kind: value.kind,
                blockId: value.blockId,
                document: value.document,
            }
        case "expand-coverage":
            if (typeof value.blockId !== "number")
                invalid("Housekeeping expand-coverage blockId is not a number.")
            if (typeof value.endId !== "string")
                invalid("Housekeeping expand-coverage endId is not a string.")
            return {
                kind: "expand-coverage",
                blockId: value.blockId,
                endId: value.endId,
                messageIds: validateStringArray(
                    value.messageIds,
                    "Housekeeping expand-coverage messageIds",
                ),
            }
        case "select-version":
        case "select-stored-version":
            if (typeof value.blockId !== "number")
                invalid(`Housekeeping ${value.kind} blockId is not a number.`)
            if (typeof value.version !== "number")
                invalid(`Housekeeping ${value.kind} version is not a number.`)
            return {
                kind: value.kind,
                blockId: value.blockId,
                version: value.version,
            }
        case "set-activation":
            if (typeof value.blockId !== "number")
                invalid("Housekeeping set-activation blockId is not a number.")
            if (typeof value.active !== "boolean")
                invalid("Housekeeping set-activation active is not a boolean.")
            if (typeof value.deactivatedByUser !== "boolean")
                invalid("Housekeeping set-activation deactivatedByUser is not a boolean.")
            for (const field of ["deactivatedAt", "deactivatedByBlockId"] as const) {
                if (
                    value[field] !== undefined &&
                    (typeof value[field] !== "number" || !Number.isFinite(value[field]))
                )
                    invalid(`Housekeeping set-activation ${field} is not a finite number.`)
            }
            return {
                kind: "set-activation",
                blockId: value.blockId,
                active: value.active,
                deactivatedByUser: value.deactivatedByUser,
                ...(value.deactivatedAt !== undefined
                    ? { deactivatedAt: value.deactivatedAt as number }
                    : {}),
                ...(value.deactivatedByBlockId !== undefined
                    ? { deactivatedByBlockId: value.deactivatedByBlockId as number }
                    : {}),
            }
        default:
            invalid(`Housekeeping edit kind ${JSON.stringify(value.kind)} is invalid.`)
    }
}

function validateEdit(value: unknown): HousekeepingEdit {
    if (!isRecord(value)) invalid("Housekeeping edit is not an object.")
    if (typeof value.kind !== "string") invalid("Housekeeping edit kind is not a string.")
    if (value.kind === "change-compression-savings") {
        if (typeof value.tokens !== "number" || !Number.isFinite(value.tokens))
            invalid("Housekeeping change-compression-savings tokens is not a finite number.")
        return { kind: "change-compression-savings", tokens: value.tokens }
    }
    if (value.kind === "prune-tools") {
        if (!Array.isArray(value.tools)) invalid("Housekeeping prune-tools tools is not an array.")
        if (
            typeof value.pruneTokens !== "number" ||
            !Number.isFinite(value.pruneTokens) ||
            value.pruneTokens < 0
        )
            invalid("Housekeeping prune-tools pruneTokens is invalid.")
        return {
            kind: "prune-tools",
            tools: value.tools.map((tool) => {
                if (
                    !isRecord(tool) ||
                    typeof tool.callId !== "string" ||
                    typeof tool.tokenCount !== "number" ||
                    !Number.isFinite(tool.tokenCount) ||
                    tool.tokenCount < 0
                )
                    invalid("Housekeeping prune-tools tool is invalid.")
                return { callId: tool.callId, tokenCount: tool.tokenCount }
            }),
            pruneTokens: value.pruneTokens,
        }
    }
    if (value.kind === "edit-memo") {
        if (!Array.isArray(value.edits)) invalid("Housekeeping edit-memo edits is not an array.")
        return {
            kind: "edit-memo",
            edits: value.edits.map(validateMemoEdit),
        }
    }
    if (value.kind === "replace-memo") {
        const memo = validatedNullableMemo(value.memo)
        return { kind: "replace-memo", memo: structuredClone(memo) }
    }
    if (value.kind === "replace-todo-status") {
        if (!Array.isArray(value.todos))
            invalid("Housekeeping replace-todo-status todos is not an array.")
        return {
            kind: "replace-todo-status",
            todos: structuredClone(value.todos) as unknown[],
        }
    }
    return validateBlockEdit(value)
}

function restoreCompressionReport(value: unknown): CompressionReport {
    if (!isRecord(value)) invalid("Housekeeping staging compressionReport is not an object.")
    if (!Array.isArray(value.entries))
        invalid("Housekeeping staging compressionReport entries is not an array.")
    const entries = value.entries.map((entry) => {
        if (!isRecord(entry)) invalid("Housekeeping compressionReport entry is not an object.")
        if (typeof entry.blockId !== "number")
            invalid("Housekeeping compressionReport entry blockId is not a number.")
        if (typeof entry.runId !== "number")
            invalid("Housekeeping compressionReport entry runId is not a number.")
        if (typeof entry.summary !== "string")
            invalid("Housekeeping compressionReport entry summary is not a string.")
        if (typeof entry.summaryTokens !== "number")
            invalid("Housekeeping compressionReport entry summaryTokens is not a number.")
        return {
            blockId: entry.blockId,
            runId: entry.runId,
            summary: entry.summary,
            summaryTokens: entry.summaryTokens,
        }
    })
    if (value.topic !== undefined && typeof value.topic !== "string")
        invalid("Housekeeping staging compressionReport topic is not a string.")
    return value.topic === undefined ? { entries } : { entries, topic: value.topic }
}

function restoreOperation(value: unknown): HousekeepingAcceptedOperation {
    if (!isRecord(value)) invalid("Housekeeping accepted operation is not an object.")
    if (typeof value.messageId !== "string")
        invalid("Housekeeping accepted operation messageId is not a string.")
    if (typeof value.callId !== "string")
        invalid("Housekeeping accepted operation callId is not a string.")
    if (typeof value.tool !== "string")
        invalid("Housekeeping accepted operation tool is not a string.")
    if (typeof value.result !== "string")
        invalid("Housekeeping accepted operation result is not a string.")
    if (!Array.isArray(value.edits))
        invalid("Housekeeping accepted operation edits is not an array.")
    return {
        messageId: value.messageId,
        callId: value.callId,
        tool: value.tool,
        input: structuredClone(value.input),
        result: value.result,
        edits: value.edits.map(validateEdit),
    }
}

export function restoreHousekeepingStaging(value: unknown): HousekeepingStaging {
    if (!isRecord(value)) invalid("Housekeeping staging is not an object.")
    if (!Array.isArray(value.entryEdits))
        invalid("Housekeeping staging entryEdits is not an array.")
    if (!Array.isArray(value.operations))
        invalid("Housekeeping staging operations is not an array.")
    return {
        entryEdits: value.entryEdits.map(validateEdit),
        operations: value.operations.map(restoreOperation),
        compressionReport: restoreCompressionReport(value.compressionReport),
    }
}

export function restoreHousekeepingEntry(value: unknown): HousekeepingEntry {
    if (!isRecord(value)) invalid("Housekeeping entry is not an object.")
    if (typeof value.episodeId !== "string" || value.episodeId.length === 0)
        invalid("Housekeeping entry episodeId must be a nonempty string.")
    if (!Array.isArray(value.blocks)) invalid("Housekeeping entry blocks is not an array.")
    const seenBlockIds = new Set<number>()
    const blocks = value.blocks.map((block, index) => {
        validateCompressionBlock(block, `entry.blocks[${index}]`)
        rejectInterpretationBuffers(block)
        const restored = structuredClone(block) as CompressionBlock
        if (seenBlockIds.has(restored.blockId))
            invalid(
                `Housekeeping entry contains duplicate block ID ${JSON.stringify(restored.blockId)}.`,
            )
        seenBlockIds.add(restored.blockId)
        return restored
    })
    return {
        episodeId: value.episodeId,
        memo: validatedNullableMemo(value.memo),
        blocks,
    }
}
