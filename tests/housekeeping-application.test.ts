import assert from "node:assert/strict"
import test from "node:test"
import { applyCompressionCreation } from "../lib/compress/state"
import type { CompressionCreation } from "../lib/compress/types"
import {
    applyHousekeepingStaging,
    restoreHousekeepingApplication,
} from "../lib/housekeeping/application"
import type { HousekeepingEntry } from "../lib/housekeeping/repository"
import type {
    HousekeepingAcceptedOperation,
    HousekeepingEdit,
    HousekeepingStaging,
} from "../lib/housekeeping/staging"
import type { HousekeepingMemoEdit } from "../lib/housekeeping/staging-memo"
import { createSessionState } from "../lib/state/state"
import type { CompressionBlock, SessionState, SkillContext } from "../lib/state/types"

const EPISODE_ID = "episode-application"

test("resolved savings adjustments preserve the sweep counter and reverse their signed contribution", async () => {
    const state = createSessionState()
    state.stats.totalPruneTokens = 20
    state.stats.pruneTokenCounter = 7
    const entry: HousekeepingEntry = { episodeId: EPISODE_ID, memo: null, blocks: [] }
    const staging = stagingOf(
        [],
        [
            operation("command-message", "command-call", [
                { kind: "change-compression-savings", tokens: -12 },
                { kind: "change-compression-savings", tokens: 5 },
            ]),
        ],
    )
    const application = await applyHousekeepingStaging(state, entry, staging)
    assert.equal(state.stats.totalPruneTokens, 13)
    assert.equal(state.stats.pruneTokenCounter, 7)
    restoreHousekeepingApplication(state, application, "undo")
    assert.equal(state.stats.totalPruneTokens, 20)
    assert.equal(state.stats.pruneTokenCounter, 7)
    restoreHousekeepingApplication(state, application, "redo")
    assert.equal(state.stats.totalPruneTokens, 13)
    assert.equal(state.stats.pruneTokenCounter, 7)
})

test("staged tool pruning applies saved accounting and restores only unchanged removal entries", async () => {
    const state = createSessionState()
    state.stats.totalPruneTokens = 20
    state.stats.pruneTokenCounter = 7
    state.prune.tools.set("old", 5)
    const entry: HousekeepingEntry = { episodeId: EPISODE_ID, memo: null, blocks: [] }
    const staging = stagingOf(
        [],
        [
            operation("sweep-message", "sweep-call", [
                {
                    kind: "prune-tools",
                    tools: [
                        { callId: "a", tokenCount: 11 },
                        { callId: "old", tokenCount: 9 },
                    ],
                    pruneTokens: 27,
                },
            ]),
        ],
    )
    const application = await applyHousekeepingStaging(state, entry, staging)
    assert.equal(state.stats.totalPruneTokens, 47)
    assert.equal(state.stats.pruneTokenCounter, 0)
    assert.equal(state.prune.tools.get("a"), 11)
    assert.equal(state.prune.tools.get("old"), 9)
    state.prune.tools.set("unrelated", 13)
    restoreHousekeepingApplication(state, application, "undo")
    assert.equal(state.stats.totalPruneTokens, 20)
    assert.equal(state.stats.pruneTokenCounter, 7)
    assert.equal(state.prune.tools.has("a"), false)
    assert.equal(state.prune.tools.get("old"), 5)
    assert.equal(state.prune.tools.get("unrelated"), 13)
    restoreHousekeepingApplication(state, application, "redo")
    assert.equal(state.stats.totalPruneTokens, 47)
    assert.equal(state.stats.pruneTokenCounter, 0)
    assert.equal(state.prune.tools.get("a"), 11)
    assert.equal(state.prune.tools.get("old"), 9)
    state.prune.tools.set("old", 99)
    restoreHousekeepingApplication(state, application, "undo")
    assert.equal(state.prune.tools.get("old"), 99)
    assert.equal(state.prune.tools.get("unrelated"), 13)
})

function makeBlock(
    blockId: number,
    runId: number,
    overrides: Partial<CompressionBlock> = {},
): CompressionBlock {
    return {
        blockId,
        runId,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 0,
        summaryTokens: 0,
        durationMs: 0,
        mode: "range",
        topic: `Topic ${blockId}`,
        startId: `m${blockId}`,
        endId: `m${blockId}`,
        anchorMessageId: `m${blockId}`,
        compressMessageId: `compress-${blockId}`,
        compressCallId: `call-${blockId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [],
        effectiveToolIds: [],
        createdAt: blockId,
        summary: `Summary ${blockId}`,
        summaryVersions: [],
        activeVersionIndex: 1,
        ...overrides,
    }
}

function appendMemo(content: string): HousekeepingMemoEdit {
    return { kind: "edit-memo", edits: [{ type: "append", content }] }
}

function operation(
    messageId: string,
    callId: string,
    edits: HousekeepingEdit[],
): HousekeepingAcceptedOperation {
    return { messageId, callId, tool: "housekeeping", input: {}, result: "", edits }
}

function stagingOf(
    entryEdits: HousekeepingEdit[],
    operations: HousekeepingAcceptedOperation[],
): HousekeepingStaging {
    return { entryEdits, operations, compressionReport: { entries: [] } }
}

function skill(name: string, callId: string): SkillContext {
    return {
        name,
        callId,
        input: { name },
        title: `${name} title`,
        output: `${name} output`,
        metadata: { source: "test" },
    }
}

function case1Block(): CompressionBlock {
    return makeBlock(1, 1, {
        summary: "Original.",
        summaryVersions: [],
        activeVersionIndex: 1,
        effectiveMessageIds: ["m1"],
        directMessageIds: ["m1"],
        startId: "m1",
        endId: "m0001",
        anchorMessageId: "m1",
        compressedTokens: 10,
    })
}

function case1Session(): SessionState {
    const state = createSessionState()
    const block = case1Block()
    state.memo = ["Committed."]
    state.prune.messages.blocksById.set(block.blockId, block)
    state.prune.messages.activeBlockIds.add(block.blockId)
    state.prune.messages.activeByAnchorMessageId.set(block.anchorMessageId, block.blockId)
    state.prune.messages.byMessageId.set("m1", {
        tokenCount: 10,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    state.prune.messages.nextBlockId = 2
    state.prune.messages.nextRunId = 2
    return state
}

function case1Entry(): HousekeepingEntry {
    return {
        episodeId: EPISODE_ID,
        memo: ["Committed."],
        blocks: [case1Block()],
    }
}

function case1Staging(): HousekeepingStaging {
    return stagingOf(
        [],
        [
            operation("m-memo", "c-memo", [appendMemo("Alpha")]),
            operation("m-block", "c-block", [
                { kind: "append-summary", blockId: 1, text: " Tail." },
                { kind: "replace-summary", blockId: 1, document: "Resolved." },
                { kind: "expand-coverage", blockId: 1, endId: "m0002", messageIds: ["m2"] },
                { kind: "select-version", blockId: 1, version: 2 },
            ]),
        ],
    )
}

function case2Parent(): CompressionBlock {
    return makeBlock(1, 1, {
        summary: "Parent.",
        effectiveMessageIds: ["m1"],
        directMessageIds: ["m1"],
        startId: "m1",
        endId: "m1",
        anchorMessageId: "m1",
        compressedTokens: 20,
    })
}

function case2Creation(): CompressionCreation {
    return {
        block: makeBlock(2, 3, {
            createdAt: 456,
            summary: "Resolved summary.",
            summaryVersions: [],
            activeVersionIndex: 1,
            effectiveMessageIds: ["m2", "m1"],
            directMessageIds: ["m2"],
            includedBlockIds: [1],
            consumedBlockIds: [1],
            startId: "m2",
            endId: "m2",
            anchorMessageId: "m2",
            compressedTokens: 30,
        }),
        selectedMessages: [{ messageId: "m2", tokenCount: 30 }],
        inheritedMessageIds: ["m1"],
        pruneTokens: 37,
    }
}

test("case 1: ordered memo and block edits apply, undo, and redo", async () => {
    const state = case1Session()
    const entry = case1Entry()
    const staging = case1Staging()
    const expectedEntry = structuredClone(entry)
    const expectedStaging = structuredClone(staging)

    const application = await applyHousekeepingStaging(state, entry, staging)

    assert.deepEqual(entry, expectedEntry)
    assert.deepEqual(staging, expectedStaging)
    assert.deepEqual(application.creations, [])
    assert.deepEqual(application.removedAnchors, { contextLimit: [], turn: [], iteration: [] })
    assert.deepEqual(application.accounting, { totalPruneTokens: 0, pruneTokenCounter: 0 })
    assert.deepEqual(application.memo, {
        before: ["Committed."],
        after: ["Committed.", "Alpha"],
    })

    assert.deepEqual(state.memo, ["Committed.", "Alpha"])
    assert.equal(
        (state.memo ?? []).filter((item): item is string => typeof item === "string").join("\n"),
        "Committed.\nAlpha",
    )
    const applied = state.prune.messages.blocksById.get(1)!
    assert.deepEqual(applied.summaryVersions, ["Resolved."])
    assert.equal(applied.activeVersionIndex, 2)
    assert.equal(applied.endId, "m0002")
    assert.deepEqual(applied.effectiveMessageIds, ["m1", "m2"])
    assert.equal(applied.pendingEditBuffer, undefined)
    assert.equal(applied.pendingExpandedMessageIds, undefined)
    assert.deepEqual(state.prune.messages.byMessageId.get("m1"), {
        tokenCount: 10,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    assert.deepEqual(state.prune.messages.byMessageId.get("m2"), {
        tokenCount: 0,
        allBlockIds: [1],
        activeBlockIds: [1],
    })

    const blockApplication = application.blocks.find((item) => item.blockId === 1)
    assert.ok(blockApplication, "block 1 application is recorded")
    assert.equal(blockApplication.summary, undefined)
    assert.equal(blockApplication.active, undefined)
    assert.deepEqual(blockApplication.summaryVersions, { before: [], after: ["Resolved."] })
    assert.deepEqual(blockApplication.activeVersionIndex, { before: 1, after: 2 })
    assert.deepEqual(blockApplication.endId, { before: "m0001", after: "m0002" })
    assert.deepEqual(blockApplication.effectiveMessageIds, {
        before: ["m1"],
        after: ["m1", "m2"],
    })

    const appliedBlock = structuredClone(applied)
    const appliedMemo = structuredClone(state.memo)

    restoreHousekeepingApplication(state, application, "undo")

    assert.deepEqual(state.memo, ["Committed."])
    const undone = state.prune.messages.blocksById.get(1)!
    assert.deepEqual(undone.summaryVersions, [])
    assert.equal(undone.activeVersionIndex, 1)
    assert.equal(undone.endId, "m0001")
    assert.deepEqual(undone.effectiveMessageIds, ["m1"])
    assert.equal(state.prune.messages.byMessageId.get("m1")!.tokenCount, 10)
    assert.equal(state.prune.messages.byMessageId.has("m2"), false)

    restoreHousekeepingApplication(state, application, "redo")

    assert.deepEqual(state.memo, appliedMemo)
    const redone = state.prune.messages.blocksById.get(1)!
    assert.deepEqual(redone.summaryVersions, ["Resolved."])
    assert.equal(redone.activeVersionIndex, 2)
    assert.equal(redone.endId, "m0002")
    assert.deepEqual(redone.effectiveMessageIds, ["m1", "m2"])
    assert.deepEqual(state.prune.messages.byMessageId.get("m2"), {
        tokenCount: 0,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
    assert.deepEqual(redone, appliedBlock)
})

test("case 2: resolved creation consumes the entry block with accounting and monotonic allocation", async () => {
    const state = createSessionState()
    const parent = case2Parent()
    applyCompressionCreation(state, {
        block: parent,
        selectedMessages: [{ messageId: "m1", tokenCount: 20 }],
        inheritedMessageIds: [],
        pruneTokens: 20,
    })
    state.stats.pruneTokenCounter = 7
    const creation = case2Creation()
    const entry: HousekeepingEntry = {
        episodeId: EPISODE_ID,
        memo: null,
        blocks: [structuredClone(parent)],
    }
    const staging = stagingOf(
        [],
        [
            operation("m-compress", "c-compress", [
                { kind: "create-block", ...structuredClone(creation) },
            ]),
        ],
    )
    const expectedEntry = structuredClone(entry)
    const expectedStaging = structuredClone(staging)

    const application = await applyHousekeepingStaging(state, entry, staging)

    assert.deepEqual(entry, expectedEntry)
    assert.deepEqual(staging, expectedStaging)
    assert.deepEqual(application.creations, [creation])
    assert.deepEqual(
        application.blocks.map((item) => item.blockId),
        [1],
    )
    const parentApplication = application.blocks[0]!
    assert.deepEqual(parentApplication.active, { before: true, after: false })
    assert.deepEqual(parentApplication.deactivatedAt, { before: undefined, after: 456 })
    assert.equal(parentApplication.deactivatedByBlockId, undefined)
    assert.deepEqual(application.memo, undefined)
    assert.deepEqual(application.protectedSkills, undefined)
    assert.deepEqual(application.accounting, { totalPruneTokens: 37, pruneTokenCounter: -7 })

    assert.equal(state.stats.totalPruneTokens, 57)
    assert.equal(state.stats.pruneTokenCounter, 0)
    assert.ok(state.prune.messages.nextBlockId >= 3)
    assert.ok(state.prune.messages.nextRunId >= 4)
    const consumed = state.prune.messages.blocksById.get(1)!
    assert.equal(consumed.active, false)
    assert.equal(consumed.deactivatedAt, 456)
    const created = state.prune.messages.blocksById.get(2)!
    assert.equal(created.active, true)
    assert.deepEqual(created.effectiveMessageIds, ["m2", "m1"])
    assert.deepEqual(state.prune.messages.byMessageId.get("m2"), {
        tokenCount: 30,
        allBlockIds: [2],
        activeBlockIds: [2],
    })
    assert.deepEqual(state.prune.messages.byMessageId.get("m1")!.activeBlockIds, [2])

    const advancedBlockId = state.prune.messages.nextBlockId
    const advancedRunId = state.prune.messages.nextRunId
    const createdSnapshot = structuredClone(created)

    restoreHousekeepingApplication(state, application, "undo")

    assert.equal(state.stats.totalPruneTokens, 20)
    assert.equal(state.stats.pruneTokenCounter, 7)
    assert.equal(state.prune.messages.blocksById.has(2), false)
    const restoredParent = state.prune.messages.blocksById.get(1)!
    assert.equal(restoredParent.active, true)
    assert.equal(restoredParent.deactivatedAt, undefined)
    assert.equal(state.prune.messages.byMessageId.has("m2"), false)
    assert.ok(state.prune.messages.nextBlockId >= advancedBlockId)
    assert.ok(state.prune.messages.nextRunId >= advancedRunId)

    restoreHousekeepingApplication(state, application, "redo")

    assert.equal(state.stats.totalPruneTokens, 57)
    assert.equal(state.stats.pruneTokenCounter, 0)
    const recreated = state.prune.messages.blocksById.get(2)!
    assert.deepEqual(recreated, createdSnapshot)
    assert.equal(recreated.createdAt, 456)
    assert.equal(recreated.summary, "Resolved summary.")
    assert.equal(state.prune.messages.blocksById.get(1)!.active, false)
    assert.equal(state.prune.messages.blocksById.get(1)!.deactivatedAt, 456)
    assert.deepEqual(state.prune.messages.byMessageId.get("m2"), {
        tokenCount: 30,
        allBlockIds: [2],
        activeBlockIds: [2],
    })
    assert.ok(state.prune.messages.nextBlockId >= advancedBlockId)
    assert.ok(state.prune.messages.nextRunId >= advancedRunId)
})

test("case 3: undo and redo preserve later independent memo and summary edits", async () => {
    const state = case1Session()
    const entry = case1Entry()
    const staging = case1Staging()
    const application = await applyHousekeepingStaging(state, entry, staging)

    state.memo = ["Later independent memo."]
    state.prune.messages.blocksById.get(1)!.summaryVersions = ["Later independent summary."]
    const laterMemo = structuredClone(state.memo)
    const laterVersions = structuredClone(state.prune.messages.blocksById.get(1)!.summaryVersions)

    restoreHousekeepingApplication(state, application, "undo")

    assert.deepEqual(state.memo, laterMemo)
    const undone = state.prune.messages.blocksById.get(1)!
    assert.deepEqual(undone.summaryVersions, laterVersions)
    assert.equal(undone.activeVersionIndex, 1)
    assert.equal(undone.endId, "m0001")
    assert.deepEqual(undone.effectiveMessageIds, ["m1"])

    restoreHousekeepingApplication(state, application, "redo")

    assert.deepEqual(state.memo, laterMemo)
    const redone = state.prune.messages.blocksById.get(1)!
    assert.deepEqual(redone.summaryVersions, laterVersions)
    assert.equal(redone.activeVersionIndex, 2)
    assert.equal(redone.endId, "m0002")
    assert.deepEqual(redone.effectiveMessageIds, ["m1", "m2"])
})

test("case 4: loaded skills become protected and cleared anchors restore per member", async () => {
    const state = createSessionState()
    const oldSkill = skill("Old", "call-old")
    const newSkill = skill("New", "call-new")
    const newerSkill = skill("Newer", "call-newer")
    state.loadedSkills = [structuredClone(newSkill)]
    state.protectedSkills = [structuredClone(oldSkill)]
    state.nudges.contextLimitAnchors = new Set(["c"])
    state.nudges.turnNudgeAnchors = new Set(["t"])
    state.nudges.iterationNudgeAnchors = new Set(["i"])

    const entry: HousekeepingEntry = { episodeId: EPISODE_ID, memo: null, blocks: [] }
    const staging = stagingOf([], [])

    const application = await applyHousekeepingStaging(state, entry, staging)

    assert.deepEqual(state.protectedSkills, [newSkill])
    assert.equal(state.nudges.contextLimitAnchors.size, 0)
    assert.equal(state.nudges.turnNudgeAnchors.size, 0)
    assert.equal(state.nudges.iterationNudgeAnchors.size, 0)
    assert.deepEqual(application.protectedSkills, {
        before: [oldSkill],
        after: [newSkill],
    })
    assert.deepEqual(application.removedAnchors, {
        contextLimit: ["c"],
        turn: ["t"],
        iteration: ["i"],
    })

    state.nudges.contextLimitAnchors.add("later")
    state.protectedSkills = [structuredClone(newerSkill)]

    restoreHousekeepingApplication(state, application, "undo")

    assert.deepEqual(state.protectedSkills, [newerSkill])
    assert.deepEqual([...state.nudges.contextLimitAnchors].sort(), ["c", "later"])
    assert.deepEqual([...state.nudges.turnNudgeAnchors], ["t"])
    assert.deepEqual([...state.nudges.iterationNudgeAnchors], ["i"])

    restoreHousekeepingApplication(state, application, "redo")

    assert.deepEqual(state.protectedSkills, [newerSkill])
    assert.deepEqual([...state.nudges.contextLimitAnchors], ["later"])
    assert.equal(state.nudges.turnNudgeAnchors.size, 0)
    assert.equal(state.nudges.iterationNudgeAnchors.size, 0)
})

test("case 5: invalid staged documents and missing blocks reject before candidate mutation", async () => {
    const entry = case1Entry()
    const invalidStaging = stagingOf(
        [],
        [
            operation("m-invalid-summary", "c-invalid-summary", [
                { kind: "select-version", blockId: 1, version: 0 },
                { kind: "append-summary", blockId: 1, text: "   " },
            ]),
        ],
    )
    const invalidState = case1Session()
    const invalidStateBefore = structuredClone(invalidState)
    const invalidEntryBefore = structuredClone(entry)
    const invalidStagingBefore = structuredClone(invalidStaging)

    await assert.rejects(
        applyHousekeepingStaging(invalidState, entry, invalidStaging),
        /Summary buffer is empty after trimming\./,
    )
    assert.deepEqual(invalidState, invalidStateBefore)
    assert.deepEqual(entry, invalidEntryBefore)
    assert.deepEqual(invalidStaging, invalidStagingBefore)

    const missingStaging = stagingOf(
        [],
        [
            operation("m-missing", "c-missing", [
                { kind: "append-summary", blockId: 99, text: " Tail." },
            ]),
        ],
    )
    const missingState = case1Session()
    const missingStateBefore = structuredClone(missingState)
    const missingEntryBefore = structuredClone(entry)
    const missingStagingBefore = structuredClone(missingStaging)

    await assert.rejects(applyHousekeepingStaging(missingState, entry, missingStaging), /99/)
    assert.deepEqual(missingState, missingStateBefore)
    assert.deepEqual(entry, missingEntryBefore)
    assert.deepEqual(missingStaging, missingStagingBefore)
})
