import type { CompressionBlock } from "../state/types"
import type { CompressionCreation } from "../compress/types"
import { summaryDocument } from "../summary-text"

type SummaryVersions = Pick<CompressionBlock, "summaryVersions" | "activeVersionIndex">

export function readSummaryDocument(
    block: SummaryVersions & Pick<CompressionBlock, "summary">,
    pendingDocument?: string,
): string {
    if (pendingDocument !== undefined) return summaryDocument(pendingDocument)
    const idx = block.activeVersionIndex
    if (idx === 0) return ""
    if (idx >= 2 && idx - 2 < block.summaryVersions.length)
        return summaryDocument(block.summaryVersions[idx - 2])
    return summaryDocument(block.summary).trim()
}

export function addSummaryVersion(block: SummaryVersions, document: string): void {
    block.summaryVersions.push(document)
    block.activeVersionIndex = block.summaryVersions.length + 1
}

export function materializeSummaryDocument(block: SummaryVersions, pendingDocument?: string): void {
    if (pendingDocument === undefined) return
    const document = summaryDocument(pendingDocument).trim()
    if (!document) throw new Error("Summary buffer is empty after trimming.")
    addSummaryVersion(block, document)
}

export function validateSummaryVersion(
    block: SummaryVersions,
    version: number,
    pendingDocument?: string,
): number {
    if (!Number.isInteger(version) || version < 0) {
        throw new Error(
            `Invalid version "${version}". Use 0 for disabled, 1 for original, 2+ for rewrites.`,
        )
    }
    if (version === 0) return 0
    if (version === 1) return 1
    const count = block.summaryVersions.length + (pendingDocument === undefined ? 0 : 1)
    if (version - 2 < count) return version
    throw new Error(
        `Version ${version} does not exist. Available: 0 (disabled) through ${count + 1}.`,
    )
}

export type HousekeepingBlockEdit =
    | ({ kind: "create-block" } & CompressionCreation)
    | { kind: "append-summary"; blockId: number; text: string }
    | { kind: "replace-summary"; blockId: number; document: string }
    | { kind: "rewrite-summary"; blockId: number; document: string }
    | { kind: "replace-original-summary"; blockId: number; document: string }
    | { kind: "add-summary-version"; blockId: number; document: string }
    | { kind: "select-stored-version"; blockId: number; version: number }
    | { kind: "expand-coverage"; blockId: number; endId: string; messageIds: readonly string[] }
    | { kind: "select-version"; blockId: number; version: number }
    | {
          kind: "set-activation"
          blockId: number
          active: boolean
          deactivatedByUser: boolean
          deactivatedAt?: number
          deactivatedByBlockId?: number
      }

export interface WorkingBlock {
    block: CompressionBlock
    document: string
    pendingDocument: string | undefined
    addedMessageIds: string[]
}

export async function readWorkingBlock(
    readEntryBlock: () => Promise<CompressionBlock | undefined>,
    edits: readonly HousekeepingBlockEdit[],
    blockId: number,
): Promise<WorkingBlock | undefined> {
    const entryBlock = await readEntryBlock()
    let block = entryBlock === undefined ? undefined : structuredClone(entryBlock)
    let pendingDocument: string | undefined
    const addedMessageIds: string[] = []
    if (block) {
        delete block.pendingEditBuffer
        delete block.pendingExpandedMessageIds
    }
    for (const edit of edits) {
        if (edit.kind === "create-block") {
            if (edit.block.blockId !== blockId) {
                if (block && edit.block.consumedBlockIds.includes(blockId)) {
                    block.active = false
                    block.deactivatedAt = edit.block.createdAt
                }
                continue
            }
            block = structuredClone(edit.block)
            delete block.pendingEditBuffer
            delete block.pendingExpandedMessageIds
            pendingDocument = undefined
            addedMessageIds.length = 0
            continue
        }
        if (edit.blockId !== blockId || !block) continue
        switch (edit.kind) {
            case "append-summary":
                pendingDocument = readSummaryDocument(block, pendingDocument) + edit.text
                break
            case "replace-summary":
                pendingDocument = summaryDocument(edit.document)
                break
            case "replace-original-summary":
                block.summary = summaryDocument(edit.document)
                break
            case "add-summary-version": {
                const document = summaryDocument(edit.document).trim()
                if (!document) throw new Error("Summary must not be empty.")
                addSummaryVersion(block, document)
                break
            }
            case "select-stored-version":
                block.activeVersionIndex = validateSummaryVersion(block, edit.version)
                break
            case "rewrite-summary": {
                const document = summaryDocument(edit.document).trim()
                if (!document) throw new Error("Summary must not be empty.")
                materializeSummaryDocument(block, pendingDocument)
                pendingDocument = undefined
                addSummaryVersion(block, document)
                break
            }
            case "select-version": {
                const version = validateSummaryVersion(block, edit.version, pendingDocument)
                materializeSummaryDocument(block, pendingDocument)
                pendingDocument = undefined
                block.activeVersionIndex = version
                break
            }
            case "expand-coverage":
                block.endId = edit.endId
                for (const messageId of edit.messageIds) {
                    if (block.effectiveMessageIds.includes(messageId)) continue
                    block.effectiveMessageIds.push(messageId)
                    addedMessageIds.push(messageId)
                }
                break
            case "set-activation":
                block.active = edit.active
                block.deactivatedByUser = edit.deactivatedByUser
                block.deactivatedAt = edit.deactivatedAt
                block.deactivatedByBlockId = edit.deactivatedByBlockId
                break
        }
    }
    return block === undefined
        ? undefined
        : {
              block,
              document: readSummaryDocument(block, pendingDocument),
              pendingDocument,
              addedMessageIds,
          }
}
