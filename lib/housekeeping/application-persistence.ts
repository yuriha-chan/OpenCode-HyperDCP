import { validateMemo, type Memo } from "../memo"
import { decodeSkillContexts, isRecord } from "../state/housekeeping-draft-codec"
import type { BlockApplication, HousekeepingApplication } from "./application"
import { restoreCompressionCreation } from "./staging-persistence"

function invalid(label: string): never {
    throw new Error(`Invalid housekeeping application ${label}.`)
}

function number(value: unknown): number {
    if (typeof value !== "number" || !Number.isFinite(value)) invalid("number")
    return value
}

function optionalNumber(value: unknown): number | undefined {
    return value === undefined ? undefined : number(value)
}

function text(value: unknown): string {
    if (typeof value !== "string") invalid("text")
    return value
}

function flag(value: unknown): boolean {
    if (typeof value !== "boolean") invalid("flag")
    return value
}

function texts(value: unknown): string[] {
    if (!Array.isArray(value)) invalid("string array")
    return value.map(text)
}

function memo(value: unknown): Memo | null {
    if (value === null) return null
    validateMemo(value)
    return structuredClone(value) as Memo
}

function skills(value: unknown) {
    if (!Array.isArray(value)) invalid("protected skills")
    return decodeSkillContexts(value, "Housekeeping application protectedSkills")
}

function pair<T>(value: unknown, restore: (value: unknown) => T): { before: T; after: T } {
    if (!isRecord(value)) invalid("before/after pair")
    return { before: restore(value.before), after: restore(value.after) }
}

function block(value: unknown): BlockApplication {
    if (!isRecord(value)) invalid("block")
    return {
        blockId: number(value.blockId),
        ...(value.summary !== undefined ? { summary: pair(value.summary, text) } : {}),
        ...(value.summaryVersions !== undefined
            ? { summaryVersions: pair(value.summaryVersions, texts) }
            : {}),
        ...(value.activeVersionIndex !== undefined
            ? { activeVersionIndex: pair(value.activeVersionIndex, number) }
            : {}),
        ...(value.endId !== undefined ? { endId: pair(value.endId, text) } : {}),
        ...(value.effectiveMessageIds !== undefined
            ? { effectiveMessageIds: pair(value.effectiveMessageIds, texts) }
            : {}),
        ...(value.active !== undefined ? { active: pair(value.active, flag) } : {}),
        ...(value.deactivatedByUser !== undefined
            ? { deactivatedByUser: pair(value.deactivatedByUser, flag) }
            : {}),
        ...(value.deactivatedAt !== undefined
            ? { deactivatedAt: pair(value.deactivatedAt, optionalNumber) }
            : {}),
        ...(value.deactivatedByBlockId !== undefined
            ? { deactivatedByBlockId: pair(value.deactivatedByBlockId, optionalNumber) }
            : {}),
    }
}

export function restoreHousekeepingApplication(value: unknown): HousekeepingApplication {
    if (!isRecord(value)) invalid("payload")
    if (!Array.isArray(value.creations) || !Array.isArray(value.blocks)) invalid("block lists")
    if (!Array.isArray(value.tools)) invalid("tool list")
    if (!isRecord(value.removedAnchors)) invalid("removed anchors")
    if (!isRecord(value.accounting)) invalid("accounting")
    return {
        creations: value.creations.map(restoreCompressionCreation),
        blocks: value.blocks.map(block),
        tools: value.tools.map((tool) => {
            if (!isRecord(tool)) invalid("tool")
            return { callId: text(tool.callId), ...pair(tool, optionalNumber) }
        }),
        ...(value.memo !== undefined ? { memo: pair(value.memo, memo) } : {}),
        ...(value.protectedSkills !== undefined
            ? { protectedSkills: pair(value.protectedSkills, skills) }
            : {}),
        removedAnchors: {
            contextLimit: texts(value.removedAnchors.contextLimit),
            turn: texts(value.removedAnchors.turn),
            iteration: texts(value.removedAnchors.iteration),
        },
        accounting: {
            totalPruneTokens: number(value.accounting.totalPruneTokens),
            pruneTokenCounter: number(value.accounting.pruneTokenCounter),
        },
    }
}
