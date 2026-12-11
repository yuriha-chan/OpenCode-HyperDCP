import assert from "node:assert/strict"
import test from "node:test"
import { Logger } from "../lib/logger"
import {
    resolveCompressionBlockActivity,
    syncCompressionBlocks,
    syncCompressionBlockMembership,
} from "../lib/messages/sync"
import { countAllMessageTokens } from "../lib/token-utils"
import { createSessionState, type WithParts } from "../lib/state"
import type { CompressionBlock, PrunedMessageEntry } from "../lib/state/types"

const sessionID = "ses_messages_sync"

function textMessage(id: string, role: "user" | "assistant" = "assistant"): WithParts {
    const info: Record<string, unknown> = {
        id,
        role,
        sessionID,
        agent: "assistant",
        time: { created: 1 },
    }
    if (role === "user") {
        info.model = { providerID: "anthropic", modelID: "claude-test" }
    }
    return {
        info: info as WithParts["info"],
        parts: [
            {
                id: `${id}-part`,
                messageID: id,
                sessionID,
                type: "text",
                text: `content of ${id}`,
            },
        ],
    }
}

function makeBlock(overrides: Partial<CompressionBlock>): CompressionBlock {
    return {
        blockId: 1,
        runId: 1,
        active: true,
        deactivatedByUser: false,
        compressedTokens: 0,
        summaryTokens: 0,
        durationMs: 0,
        topic: "test",
        startId: "m0001",
        endId: "m0001",
        anchorMessageId: "origin",
        compressMessageId: "origin",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [],
        effectiveToolIds: [],
        createdAt: 1,
        summary: "summary",
        summaryVersions: [],
        activeVersionIndex: 1,
        ...overrides,
    }
}

function makeEntry(overrides: Partial<PrunedMessageEntry>): PrunedMessageEntry {
    return {
        tokenCount: 1,
        allBlockIds: [],
        activeBlockIds: [],
        ...overrides,
    }
}

function entrySnapshot(entry: PrunedMessageEntry): PrunedMessageEntry {
    return {
        tokenCount: entry.tokenCount,
        allBlockIds: [...entry.allBlockIds],
        activeBlockIds: [...entry.activeBlockIds],
    }
}

test("missing coverage measurements exclude recorded lifecycle parts, not their ordinary siblings", () => {
    for (const sync of [
        (state: ReturnType<typeof createSessionState>, messages: WithParts[]) =>
            syncCompressionBlocks(state, new Logger("off"), messages),
        syncCompressionBlockMembership,
    ]) {
        const state = createSessionState()
        const entry = textMessage("entry")
        const ordinary = structuredClone(entry)
        const tool = (callID: string, name: string) =>
            ({
                id: callID,
                messageID: "entry",
                sessionID,
                type: "tool",
                callID,
                tool: name,
                state: {
                    status: "completed",
                    input: {},
                    output: "large retained boundary output ".repeat(100),
                    title: name,
                    metadata: {},
                    time: { start: 1, end: 2 },
                },
            }) as WithParts["parts"][number]
        // A same-named but unrecorded call is not granted compression protection.
        ordinary.parts.push(tool("unrecorded-entry", "enter_housekeeping"))
        entry.parts = [...ordinary.parts, tool("recorded-entry", "enter_housekeeping")]
        const leave = textMessage("leave")
        leave.parts = [tool("recorded-leave", "leave_housekeeping")]
        state.housekeepingHistory = [
            {
                id: "episode",
                sessionId: sessionID,
                entryMessageId: "entry",
                entryCallId: "recorded-entry",
                entryCreatedAt: 1,
                sourceMessageIds: [],
                baseRevision: 0,
                reference: {
                    episodeId: "episode",
                    entry: { kind: "entry", id: "entry" },
                    checkpoint: { kind: "checkpoint", id: "checkpoint" },
                },
                entryCheckpoint: { kind: "checkpoint", id: "checkpoint" },
                operations: [],
                completed: {
                    leaveMessageId: "leave",
                    leaveCallId: "recorded-leave",
                    receipt: "done",
                    commitRevision: 1,
                    application: { kind: "application", id: "application" },
                },
            },
        ]
        state.prune.messages.blocksById.set(
            1,
            makeBlock({
                anchorMessageId: "entry",
                compressMessageId: "leave",
                effectiveMessageIds: ["entry", "leave"],
            }),
        )
        state.prune.messages.activeBlockIds.add(1)
        const messages = [entry, leave]
        const before = structuredClone(messages)
        sync(state, messages)
        assert.equal(state.prune.messages.blocksById.get(1)?.active, true)
        assert.equal(
            state.prune.messages.byMessageId.get("entry")?.tokenCount,
            countAllMessageTokens(ordinary),
        )
        assert.equal(state.prune.messages.byMessageId.get("leave")?.tokenCount, 0)
        sync(state, messages)
        assert.equal(
            state.prune.messages.byMessageId.get("entry")?.tokenCount,
            countAllMessageTokens(ordinary),
        )
        assert.deepEqual(messages, before)
    }
})

test("block activity resolution preserves user deactivation and does not use summary selection", () => {
    const block = makeBlock({
        active: false,
        activeVersionIndex: 0,
        effectiveMessageIds: ["m1"],
        deactivatedAt: 5,
        deactivatedByBlockId: 9,
    })
    const before = structuredClone(block)
    const ids = new Set(["origin", "m1"])
    assert.deepEqual(resolveCompressionBlockActivity(block, ids, 123), {
        active: true,
        deactivatedAt: undefined,
        deactivatedByBlockId: undefined,
        missingOrigin: false,
    })
    const userDeactivated = { ...block, deactivatedByUser: true }
    assert.deepEqual(resolveCompressionBlockActivity(userDeactivated, ids, 123), {
        active: false,
        deactivatedAt: 5,
        deactivatedByBlockId: 9,
        missingOrigin: false,
    })
    assert.deepEqual(
        resolveCompressionBlockActivity({ ...userDeactivated, deactivatedAt: undefined }, ids, 123),
        {
            active: false,
            deactivatedAt: 123,
            deactivatedByBlockId: 9,
            missingOrigin: false,
        },
    )
    assert.deepEqual(block, before)
    assert.deepEqual(userDeactivated, { ...before, deactivatedByUser: true })
    assert.deepEqual([...ids], ["origin", "m1"])
})

test("block activity resolution deactivates unavailable coverage at the supplied time", () => {
    const block = makeBlock({
        effectiveMessageIds: ["m1"],
        deactivatedByUser: true,
        deactivatedAt: 5,
        deactivatedByBlockId: 9,
    })
    const before = structuredClone(block)
    for (const ids of [new Set(["m1"]), new Set(["origin"])]) {
        assert.deepEqual(resolveCompressionBlockActivity(block, ids, 456), {
            active: false,
            deactivatedAt: 456,
            deactivatedByBlockId: undefined,
            missingOrigin: true,
        })
    }
    assert.equal(
        resolveCompressionBlockActivity({ ...block, compressMessageId: "" }, new Set(["m1"]), 456)
            .missingOrigin,
        true,
    )
    assert.deepEqual(block, before)
})

test("syncCompressionBlocks appends overlapping block coverage in block creation order", () => {
    const state = createSessionState()
    state.prune.messages.blocksById.set(
        1,
        makeBlock({
            blockId: 1,
            createdAt: 1,
            compressMessageId: "origin-1",
            effectiveMessageIds: ["m1", "m2"],
        }),
    )
    state.prune.messages.blocksById.set(
        2,
        makeBlock({
            blockId: 2,
            createdAt: 2,
            compressMessageId: "origin-2",
            effectiveMessageIds: ["m2", "m3"],
        }),
    )

    syncCompressionBlocks(state, new Logger(false), [
        textMessage("origin-1"),
        textMessage("origin-2"),
        textMessage("m1"),
        textMessage("m2"),
        textMessage("m3"),
    ])

    const byMessageId = state.prune.messages.byMessageId
    assert.deepEqual(byMessageId.get("m1")?.allBlockIds, [1])
    assert.deepEqual(byMessageId.get("m1")?.activeBlockIds, [1])
    assert.deepEqual(byMessageId.get("m2")?.allBlockIds, [1, 2])
    assert.deepEqual(byMessageId.get("m2")?.activeBlockIds, [1, 2])
    assert.deepEqual(byMessageId.get("m3")?.allBlockIds, [2])
    assert.deepEqual(byMessageId.get("m3")?.activeBlockIds, [2])
})

test("syncCompressionBlocks preserves unusual normalized ID order for existing entries", () => {
    const state = createSessionState()
    state.prune.messages.blocksById.set(
        1,
        makeBlock({
            blockId: 1,
            createdAt: 1,
            effectiveMessageIds: ["m1"],
        }),
    )
    state.prune.messages.blocksById.set(
        2,
        makeBlock({
            blockId: 2,
            createdAt: 2,
            effectiveMessageIds: ["m1"],
        }),
    )
    state.prune.messages.byMessageId.set(
        "m1",
        makeEntry({ allBlockIds: [2, 1], activeBlockIds: [2, 1] }),
    )

    syncCompressionBlocks(state, new Logger(false), [textMessage("origin"), textMessage("m1")])

    const entry = state.prune.messages.byMessageId.get("m1")
    assert.deepEqual(entry?.allBlockIds, [2, 1])
    assert.deepEqual(entry?.activeBlockIds, [2, 1])
})

test("syncCompressionBlocks normalizes invalid and duplicate allBlockIds", () => {
    const state = createSessionState()
    state.prune.messages.blocksById.set(
        1,
        makeBlock({
            blockId: 1,
            createdAt: 1,
            effectiveMessageIds: ["m1"],
        }),
    )
    state.prune.messages.blocksById.set(
        2,
        makeBlock({
            blockId: 2,
            createdAt: 2,
            effectiveMessageIds: ["m1"],
        }),
    )
    state.prune.messages.byMessageId.set(
        "m1",
        makeEntry({
            allBlockIds: [2, 2, -5, 0, 1.5, 1] as number[],
            activeBlockIds: [999],
        }),
    )

    syncCompressionBlocks(state, new Logger(false), [textMessage("origin"), textMessage("m1")])

    const entry = state.prune.messages.byMessageId.get("m1")
    assert.deepEqual(entry?.allBlockIds, [2, 1])
    assert.deepEqual(entry?.activeBlockIds, [2, 1])
})

test("syncCompressionBlocks drops inactive block associations from activeBlockIds only", () => {
    const state = createSessionState()
    state.prune.messages.blocksById.set(
        1,
        makeBlock({
            blockId: 1,
            createdAt: 1,
            effectiveMessageIds: ["m1"],
        }),
    )
    state.prune.messages.blocksById.set(
        2,
        makeBlock({
            blockId: 2,
            createdAt: 2,
            deactivatedByUser: true,
            effectiveMessageIds: ["m1"],
        }),
    )
    state.prune.messages.byMessageId.set(
        "m1",
        makeEntry({ allBlockIds: [1, 2], activeBlockIds: [1, 2] }),
    )

    syncCompressionBlocks(state, new Logger(false), [textMessage("origin"), textMessage("m1")])

    const entry = state.prune.messages.byMessageId.get("m1")
    assert.deepEqual(entry?.allBlockIds, [1, 2])
    assert.deepEqual(entry?.activeBlockIds, [1])
})

test("syncCompressionBlocks tracks new entries and skips repeated or absent message IDs", () => {
    const state = createSessionState()
    state.prune.messages.blocksById.set(
        1,
        makeBlock({
            blockId: 1,
            createdAt: 1,
            effectiveMessageIds: ["m1", "m1", "ghost", "m2"],
        }),
    )

    syncCompressionBlocks(state, new Logger(false), [
        textMessage("origin"),
        textMessage("m1"),
        textMessage("m2"),
    ])

    const byMessageId = state.prune.messages.byMessageId
    assert.deepEqual(byMessageId.get("m1")?.allBlockIds, [1])
    assert.deepEqual(byMessageId.get("m1")?.activeBlockIds, [1])
    assert.deepEqual(byMessageId.get("m2")?.allBlockIds, [1])
    assert.deepEqual(byMessageId.get("m2")?.activeBlockIds, [1])
    assert.equal(byMessageId.has("ghost"), false)
    assert.equal(typeof byMessageId.get("m1")?.tokenCount, "number")
})

test("syncCompressionBlocks is idempotent across repeated invocations", () => {
    const state = createSessionState()
    state.prune.messages.blocksById.set(
        1,
        makeBlock({
            blockId: 1,
            createdAt: 1,
            effectiveMessageIds: ["m1", "m2"],
        }),
    )
    state.prune.messages.blocksById.set(
        2,
        makeBlock({
            blockId: 2,
            createdAt: 2,
            effectiveMessageIds: ["m2", "m3"],
        }),
    )
    state.prune.messages.byMessageId.set("m1", makeEntry({ allBlockIds: [2], activeBlockIds: [2] }))
    const messages = [
        textMessage("origin"),
        textMessage("m1"),
        textMessage("m2"),
        textMessage("m3"),
    ]

    syncCompressionBlocks(state, new Logger(false), messages)
    const first = new Map(
        Array.from(state.prune.messages.byMessageId, ([id, entry]) => [id, entrySnapshot(entry)]),
    )
    syncCompressionBlocks(state, new Logger(false), messages)
    const second = new Map(
        Array.from(state.prune.messages.byMessageId, ([id, entry]) => [id, entrySnapshot(entry)]),
    )

    assert.deepEqual(second, first)
})
