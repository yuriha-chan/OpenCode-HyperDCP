import type { HousekeepingMemoEdit } from "./staging-memo"
import type { HousekeepingBlockEdit } from "./staging-block"

export interface HousekeepingToolPruning {
    kind: "prune-tools"
    tools: Array<{ callId: string; tokenCount: number }>
    pruneTokens: number
}

export type HousekeepingEdit =
    | HousekeepingMemoEdit
    | HousekeepingBlockEdit
    | HousekeepingToolPruning
    | { kind: "change-compression-savings"; tokens: number }

export interface HousekeepingAcceptedOperation {
    messageId: string
    callId: string
    tool: string
    input: unknown
    result: string
    edits: HousekeepingEdit[]
}

export interface CompressionReport {
    entries: Array<{
        blockId: number
        runId: number
        summary: string
        summaryTokens: number
    }>
    topic?: string
}

export interface HousekeepingStaging {
    entryEdits: HousekeepingEdit[]
    operations: HousekeepingAcceptedOperation[]
    compressionReport: CompressionReport
}
