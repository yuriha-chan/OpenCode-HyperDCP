import "./helpers/storage-env"
import assert from "node:assert/strict"
import test from "node:test"
import { wrapCompressedSummary } from "../lib/compress/state"
import {
    addOrdinaryWorkAfterLeave,
    commitBlock as seedCommittedBlock,
    createHousekeepingHarness,
    stageBlock,
    visibleText,
    type HousekeepingHarness,
} from "./helpers/housekeeping"
import { readWorkingBlock, type HousekeepingBlockEdit } from "../lib/housekeeping/staging-block"

async function commitBlock(h: HousekeepingHarness, summary?: string): Promise<void> {
    await seedCommittedBlock(h, summary)
    addOrdinaryWorkAfterLeave(h, `commit-work-${h.history.length}`)
}

async function contextText(h: HousekeepingHarness): Promise<string> {
    return visibleText(
        (await h.render()).map((message) => ({
            ...message,
            parts: message.parts.filter((part) => part.type === "text"),
        })),
    )
}

test("summary tools edit document text without exposing legacy wrappers in any version", async (t) => {
    const h = await createHousekeepingHarness(t)
    await commitBlock(h)
    const original = await h.run("fetch_summary_versions", { blockId: 1, version: 1 })
    assert.match(original, /Parser findings\./)
    assert.doesNotMatch(original, /Compressed conversation section|dcp-message-id/)

    await h.enter()
    await h.run("rewrite_summary", {
        blockId: 1,
        summary: wrapCompressedSummary(99, "## Findings\nOriginal body.", "m0099"),
    })
    const rewritten = await h.run("fetch_summary_versions", { blockId: 1, version: 2 })
    assert.match(rewritten, /## Findings\nOriginal body\./)
    assert.doesNotMatch(rewritten, /Compressed conversation section|dcp-message-id/)
    await h.run("edit_summary", { blockId: 1, oldString: "Original", newString: "Edited" })
    await h.run("append_summary", { blockId: 1, text: " More details." })
    const pending = await h.versions()
    assert.match(pending, /Edited body\. More details\./)
    assert.doesNotMatch(pending, /Compressed conversation section|dcp-message-id/)
    await h.leave({ force: true })
    const projected = await contextText(h)
    assert.match(projected, /\[Compressed conversation section\]\n## Findings/)
    assert.match(projected, /<dcp-message-id[^>]*>b1<\/dcp-message-id>/)
    assert.doesNotMatch(projected, />b99<|m0099/)
})

test("expand_block requires housekeeping and leaves ordinary messages uncompressed", async (t) => {
    const h = await createHousekeepingHarness(t)
    await commitBlock(h)

    await assert.rejects(
        h.run("expand_block", { blockId: 1, endId: "m0004" }),
        /enter_housekeeping/i,
    )

    const rendered = await h.render()
    for (const id of ["source-3", "source-4"]) {
        assert.ok(rendered.some((message) => message.info.id === id))
    }
    assert.match(await contextText(h), /Parser findings\./)
    h.assertSessionReads()
})

for (const endId of ["m0003", "m0004"]) {
    test(`expand_block stages coverage through ${endId} and replaces added messages with the summary on leave`, async (t) => {
        const h = await createHousekeepingHarness(t)
        await commitBlock(h)
        await h.enter()

        await h.run("expand_block", { blockId: 1, endId })

        const before = await h.render()
        for (const id of ["source-3", "source-4"]) {
            assert.ok(before.some((message) => message.info.id === id))
        }
        assert.match(
            await h.run("recall_compressed", {
                action: "search",
                blockId: 1,
                query: "Keep the newline constraint",
            }),
            /Keep the newline constraint/,
        )
        assert.match(await contextText(h), /Parser findings\./)
        await h.leave()

        const after = await h.render()
        for (const id of ["source-1", "source-2", "source-3"]) {
            assert.ok(!after.some((message) => message.info.id === id))
        }
        assert.equal(
            after.some((message) => message.info.id === "source-4"),
            endId === "m0003",
        )
        const text = await contextText(h)
        assert.match(text, /Parser findings\./)
        assert.doesNotMatch(text, /Keep the newline constraint\./)
        assert.equal(text.includes("Use the documented parser API."), endId === "m0003")
        assert.match(await h.versions(), /1 version\(s\) available/)
        h.assertSessionReads()
    })
}

test("successive expansions accumulate and commit together with an appended summary", async (t) => {
    const h = await createHousekeepingHarness(t)
    await commitBlock(h)
    await h.enter()
    await h.run("expand_block", { blockId: 1, endId: "m0003" })
    await h.run("append_summary", { blockId: 1, text: " Preserve the newline constraint." })
    await h.run("expand_block", { blockId: 1, endId: "m0004" })
    await h.run("append_summary", { blockId: 1, text: " Use the documented API." })

    const draft = await h.versions()
    assert.match(
        draft,
        /Parser findings\. Preserve the newline constraint\. Use the documented API\./,
    )
    const before = await h.render()
    assert.ok(before.some((message) => message.info.id === "source-3"))
    assert.ok(before.some((message) => message.info.id === "source-4"))
    assert.doesNotMatch(await contextText(h), /Preserve the newline constraint\./)

    await h.leave()

    const after = await h.render()
    for (const id of ["source-1", "source-2", "source-3", "source-4"]) {
        assert.ok(!after.some((message) => message.info.id === id))
    }
    assert.match(
        await contextText(h),
        /Parser findings\. Preserve the newline constraint\. Use the documented API\./,
    )
    assert.match(await h.versions(), /Active version: v2\b/)
    assert.match(await h.versions(), /2 version\(s\) available/)
    h.assertSessionReads()
})

test("a block staged in the current transaction can be expanded before leave", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h)

    await h.run("expand_block", { blockId: 1, endId: "m0004" })

    const before = await h.render()
    for (const id of ["source-1", "source-2", "source-3", "source-4"]) {
        assert.ok(before.some((message) => message.info.id === id))
    }
    assert.doesNotMatch(await contextText(h), /Parser findings\./)
    await h.leave()

    const after = await h.render()
    for (const id of ["source-1", "source-2", "source-3", "source-4"]) {
        assert.ok(!after.some((message) => message.info.id === id))
    }
    assert.match(await contextText(h), /Parser findings\./)
    h.assertSessionReads()
})

test("expand retries after restart return the recorded result without duplicating coverage", async (t) => {
    const h = await createHousekeepingHarness(t)
    await commitBlock(h)
    await h.enter()
    const args = { blockId: 1, endId: "m0003" }
    const first = await h.run("expand_block", args, { callID: "expand-retry" })
    await h.restart()
    assert.equal(await h.run("expand_block", args, { callID: "expand-retry" }), first)
    await h.run("append_summary", { blockId: 1, text: " Retried expansion." })
    await h.leave()
    assert.match(await h.versions(1, 2), /Retried expansion\./)
    h.assertSessionReads()
})

for (const { name, args, error } of [
    { name: "unknown block", args: { blockId: 999, endId: "m0004" }, error: /block.*not found/i },
    {
        name: "unknown message reference",
        args: { blockId: 1, endId: "m9999" },
        error: /message|reference|boundary/i,
    },
    {
        name: "malformed reference",
        args: { blockId: 1, endId: "not-a-reference" },
        error: /reference|boundary/i,
    },
    {
        name: "block reference instead of a message",
        args: { blockId: 1, endId: "b1" },
        error: /reference|boundary/i,
    },
]) {
    test(`expand_block rejects ${name} and preserves earlier draft coverage and summary edits`, async (t) => {
        const h = await createHousekeepingHarness(t)
        await commitBlock(h)
        await h.enter()
        await h.run("expand_block", { blockId: 1, endId: "m0003" })
        await h.run("append_summary", { blockId: 1, text: " Keep staged details." })
        const before = await h.versions()

        await assert.rejects(h.run("expand_block", args), error)

        assert.equal(await h.versions(), before)
        const staged = await h.render()
        assert.ok(staged.some((message) => message.info.id === "source-3"))
        assert.ok(staged.some((message) => message.info.id === "source-4"))
        await h.leave()

        const after = await h.render()
        assert.ok(!after.some((message) => message.info.id === "source-3"))
        assert.ok(after.some((message) => message.info.id === "source-4"))
        assert.match(await contextText(h), /Parser findings\. Keep staged details\./)
        assert.match(await h.versions(), /Active version: v2\b/)
        h.assertSessionReads()
    })
}

test("expand_block rejects overlap with another staged block and leaves both drafts usable", async (t) => {
    const h = await createHousekeepingHarness(t)
    await commitBlock(h)
    await h.enter()
    await h.run("expand_block", { blockId: 1, endId: "m0003" })
    await h.run("append_summary", { blockId: 1, text: " Keep staged details." })
    await stageBlock(h, "Documented API findings.", "m0004", "m0004")
    const firstBefore = await h.versions(1)
    const secondBefore = await h.versions(2)

    await assert.rejects(h.run("expand_block", { blockId: 1, endId: "m0004" }), /overlap/i)

    assert.equal(await h.versions(1), firstBefore)
    assert.equal(await h.versions(2), secondBefore)
    assert.match(
        await h.run("recall_compressed", {
            action: "search",
            blockId: 1,
            query: "Keep the newline constraint",
        }),
        /Keep the newline constraint/,
    )
    assert.match(
        await h.run("recall_compressed", {
            action: "search",
            blockId: 1,
            query: "Use the documented parser API",
        }),
        /No matches found/i,
    )
    await h.run("rewrite_summary", { blockId: 2, summary: "Retained API findings." })
    await h.leave()

    const after = await h.render()
    for (const id of ["source-1", "source-2", "source-3", "source-4"]) {
        assert.ok(!after.some((message) => message.info.id === id))
    }
    const text = await contextText(h)
    assert.match(text, /Parser findings\. Keep staged details\./)
    assert.match(text, /Retained API findings\./)
    assert.match(await h.versions(1), /Active version: v2\b/)
    assert.match(await h.versions(2), /Active version: v2\b/)
    h.assertSessionReads()
})

test("expand_block rejects overlap with a committed block without publishing prior staged edits", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h)
    await stageBlock(h, "Documented API findings.", "m0004", "m0004")
    await h.leave()
    addOrdinaryWorkAfterLeave(h, "overlap-leave-work")
    await h.enter()
    await h.run("append_summary", { blockId: 1, text: " Retained pending detail." })
    const firstBefore = await h.versions(1)
    const secondBefore = await h.versions(2)

    await assert.rejects(h.run("expand_block", { blockId: 1, endId: "m0004" }), /overlap/i)

    assert.equal(await h.versions(1), firstBefore)
    assert.equal(await h.versions(2), secondBefore)
    assert.match(
        await h.run("recall_compressed", {
            action: "search",
            blockId: 1,
            query: "Use the documented parser API",
        }),
        /No matches found/i,
    )
    assert.ok((await h.render()).some((message) => message.info.id === "source-3"))
    assert.doesNotMatch(await contextText(h), /Retained pending detail\./)
    await h.leave({ force: true })

    assert.ok((await h.render()).some((message) => message.info.id === "source-3"))
    assert.match(await contextText(h), /Parser findings\. Retained pending detail\./)
    assert.match(await contextText(h), /Documented API findings\./)
    h.assertSessionReads()
})

test("semantic working block interprets ordered document edits and ignores unrelated blocks", async (t) => {
    const h = await createHousekeepingHarness(t)
    await commitBlock(h)
    const committed = h.ctx.state.prune.messages.blocksById.get(1)
    assert.ok(committed)
    const committedSnapshot = structuredClone(committed)
    const baseline = structuredClone(committed)
    const baselineSnapshot = structuredClone(baseline)
    const readEntryBlock = t.mock.fn(async () => baseline)
    const edits: HousekeepingBlockEdit[] = [
        { kind: "append-summary", blockId: 1, text: " Alpha" },
        { kind: "replace-summary", blockId: 1, document: "Resolved document." },
        { kind: "append-summary", blockId: 1, text: " Beta" },
        { kind: "append-summary", blockId: 99, text: " Ignored." },
        { kind: "set-activation", blockId: 99, active: false, deactivatedByUser: true },
    ]
    const editsSnapshot = structuredClone(edits)

    const first = await readWorkingBlock(readEntryBlock, edits, 1)
    assert.ok(first)
    assert.equal(first.document, "Resolved document. Beta")
    assert.equal(first.pendingDocument, "Resolved document. Beta")
    assert.deepEqual(first.block.summaryVersions, [])
    assert.equal(first.block.activeVersionIndex, 1)
    assert.equal(first.block.summary, baseline.summary)
    assert.equal(readEntryBlock.mock.callCount(), 1)

    const second = await readWorkingBlock(readEntryBlock, edits, 1)
    assert.deepEqual(second, first)
    assert.equal(readEntryBlock.mock.callCount(), 2)
    assert.deepEqual(baseline, baselineSnapshot)
    assert.deepEqual(edits, editsSnapshot)
    assert.deepEqual(h.ctx.state.prune.messages.blocksById.get(1), committedSnapshot)
})

test("semantic working block materializes pending summaries before rewrite without finalizing on read", async (t) => {
    const h = await createHousekeepingHarness(t)
    await commitBlock(h)
    const committed = h.ctx.state.prune.messages.blocksById.get(1)
    assert.ok(committed)
    const baseline = structuredClone(committed)
    const baselineSnapshot = structuredClone(baseline)
    const readEntryBlock = t.mock.fn(async () => baseline)
    const edits: HousekeepingBlockEdit[] = [
        { kind: "append-summary", blockId: 1, text: " Added." },
        { kind: "rewrite-summary", blockId: 1, document: " Replacement. " },
        { kind: "append-summary", blockId: 1, text: " Tail." },
    ]
    const editsSnapshot = structuredClone(edits)

    const working = await readWorkingBlock(readEntryBlock, edits, 1)
    assert.ok(working)
    assert.deepEqual(working.block.summaryVersions, ["Parser findings. Added.", "Replacement."])
    assert.equal(working.block.activeVersionIndex, 3)
    assert.equal(working.document, "Replacement. Tail.")
    assert.equal(working.pendingDocument, "Replacement. Tail.")
    assert.equal(readEntryBlock.mock.callCount(), 1)
    assert.deepEqual(baseline, baselineSnapshot)
    assert.deepEqual(edits, editsSnapshot)
})

test("semantic working block selection materializes pending text and rejects invalid versions", async (t) => {
    const h = await createHousekeepingHarness(t)
    await commitBlock(h)
    const committed = h.ctx.state.prune.messages.blocksById.get(1)
    assert.ok(committed)
    const baseline = structuredClone(committed)
    const baselineSnapshot = structuredClone(baseline)
    const readEntryBlock = t.mock.fn(async () => baseline)

    await assert.rejects(
        readWorkingBlock(
            readEntryBlock,
            [
                { kind: "append-summary", blockId: 1, text: " Added." },
                { kind: "select-version", blockId: 1, version: 99 },
            ],
            1,
        ),
        /does not exist/,
    )
    assert.deepEqual(baseline, baselineSnapshot)

    await assert.rejects(
        readWorkingBlock(
            readEntryBlock,
            [
                { kind: "select-version", blockId: 1, version: 0 },
                { kind: "append-summary", blockId: 1, text: "   " },
                { kind: "select-version", blockId: 1, version: 0 },
            ],
            1,
        ),
        /Summary buffer is empty after trimming/,
    )
    assert.deepEqual(baseline, baselineSnapshot)

    const working = await readWorkingBlock(
        readEntryBlock,
        [
            { kind: "append-summary", blockId: 1, text: " Added." },
            { kind: "select-version", blockId: 1, version: 2 },
        ],
        1,
    )
    assert.ok(working)
    assert.deepEqual(working.block.summaryVersions, ["Parser findings. Added."])
    assert.equal(working.block.activeVersionIndex, 2)
    assert.equal(working.pendingDocument, undefined)
    assert.equal(working.document, "Parser findings. Added.")
    assert.deepEqual(baseline, baselineSnapshot)
})

test("semantic working block accumulates coverage and applies activation without discarding earlier endpoints", async (t) => {
    const h = await createHousekeepingHarness(t)
    await commitBlock(h)
    const committed = h.ctx.state.prune.messages.blocksById.get(1)
    assert.ok(committed)
    const baseline = structuredClone(committed)
    const baselineSnapshot = structuredClone(baseline)
    const readEntryBlock = t.mock.fn(async () => baseline)
    const edits: HousekeepingBlockEdit[] = [
        {
            kind: "expand-coverage",
            blockId: 1,
            endId: "m0004",
            messageIds: ["source-3", "source-4", "source-3"],
        },
        { kind: "expand-coverage", blockId: 1, endId: "m0002", messageIds: [] },
        {
            kind: "set-activation",
            blockId: 1,
            active: false,
            deactivatedByUser: true,
            deactivatedAt: 456,
        },
    ]
    const editsSnapshot = structuredClone(edits)

    const working = await readWorkingBlock(readEntryBlock, edits, 1)
    assert.ok(working)
    assert.equal(working.block.endId, "m0002")
    assert.equal(working.block.active, false)
    assert.equal(working.block.deactivatedByUser, true)
    assert.equal(working.block.deactivatedAt, 456)
    assert.deepEqual([...working.block.effectiveMessageIds].sort(), [
        "source-1",
        "source-2",
        "source-3",
        "source-4",
    ])
    assert.deepEqual(working.addedMessageIds, ["source-3", "source-4"])
    assert.deepEqual(working.block.summaryVersions, [])
    assert.equal(working.block.activeVersionIndex, 1)
    assert.equal(working.document, "Parser findings.")
    assert.equal(working.pendingDocument, undefined)
    assert.equal(readEntryBlock.mock.callCount(), 1)
    assert.deepEqual(baseline, baselineSnapshot)
    assert.deepEqual(edits, editsSnapshot)
})

test("semantic working block reads creation baselines and propagates dependency failures", async (t) => {
    const h = await createHousekeepingHarness(t)
    await commitBlock(h)
    const committed = h.ctx.state.prune.messages.blocksById.get(1)
    assert.ok(committed)

    const missing = t.mock.fn(async () => undefined)
    assert.equal(await readWorkingBlock(missing, [], 1), undefined)

    const unavailable = t.mock.fn(async () => {
        throw new Error("Entry block unavailable")
    })
    await assert.rejects(readWorkingBlock(unavailable, [], 1), /Entry block unavailable/)

    const created = structuredClone(committed)
    created.blockId = 7
    const createdSnapshot = structuredClone(created)
    const unrelated = structuredClone(committed)
    unrelated.blockId = 8
    const edits: HousekeepingBlockEdit[] = [
        {
            kind: "create-block",
            block: unrelated,
            selectedMessages: [],
            inheritedMessageIds: [],
            pruneTokens: 0,
        },
        {
            kind: "create-block",
            block: created,
            selectedMessages: [],
            inheritedMessageIds: [],
            pruneTokens: 0,
        },
        { kind: "append-summary", blockId: 8, text: " Ignored." },
        { kind: "append-summary", blockId: 7, text: " Created." },
    ]
    const editsSnapshot = structuredClone(edits)
    const noEntryBaseline = t.mock.fn(async () => undefined)

    const working = await readWorkingBlock(noEntryBaseline, edits, 7)
    assert.ok(working)
    assert.equal(working.block.blockId, 7)
    assert.equal(working.block.runId, committed.runId)
    assert.equal(working.block.createdAt, committed.createdAt)
    assert.equal(working.document, "Parser findings. Created.")
    assert.equal(working.pendingDocument, "Parser findings. Created.")
    assert.equal(noEntryBaseline.mock.callCount(), 1)
    assert.deepEqual(created, createdSnapshot)
    assert.deepEqual(edits, editsSnapshot)
})

test("staged compression creation deactivates the consumed entry block at its saved time", async (t) => {
    const h = await createHousekeepingHarness(t)
    await commitBlock(h)
    const parent = h.ctx.state.prune.messages.blocksById.get(1)!
    const baseline = structuredClone(parent)
    const created = structuredClone(parent)
    created.blockId = 2
    created.consumedBlockIds = [1]
    created.createdAt = 456
    const edits: HousekeepingBlockEdit[] = [
        {
            kind: "create-block",
            block: created,
            selectedMessages: [],
            inheritedMessageIds: [],
            pruneTokens: 0,
        },
    ]
    const before = structuredClone(edits)
    const consumed = await readWorkingBlock(async () => parent, edits, 1)
    assert.ok(consumed)
    assert.equal(consumed.block.active, false)
    assert.equal(consumed.block.deactivatedAt, 456)
    const result = await readWorkingBlock(async () => undefined, edits, 2)
    assert.ok(result)
    assert.equal(result.block.active, true)
    assert.equal(result.block.createdAt, 456)
    assert.deepEqual(parent, baseline)
    assert.deepEqual(edits, before)
})

test("staged command summary changes preserve pending tool text without materializing it", async (t) => {
    const h = await createHousekeepingHarness(t)
    await commitBlock(h)
    const baseline = structuredClone(h.ctx.state.prune.messages.blocksById.get(1)!)
    baseline.summaryVersions = ["Stored rewrite."]
    baseline.activeVersionIndex = 2
    const before = structuredClone(baseline)
    const edits: HousekeepingBlockEdit[] = [
        { kind: "append-summary", blockId: 1, text: " Pending." },
        { kind: "replace-original-summary", blockId: 1, document: "Manual original." },
        { kind: "add-summary-version", blockId: 1, document: "File version." },
        { kind: "select-stored-version", blockId: 1, version: 0 },
    ]
    const savedEdits = structuredClone(edits)
    const result = await readWorkingBlock(async () => baseline, edits, 1)
    assert.ok(result)
    assert.equal(result.block.summary, "Manual original.")
    assert.deepEqual(result.block.summaryVersions, ["Stored rewrite.", "File version."])
    assert.equal(result.block.activeVersionIndex, 0)
    assert.equal(result.block.active, baseline.active)
    assert.equal(result.pendingDocument, "Stored rewrite. Pending.")
    assert.equal(result.document, "Stored rewrite. Pending.")
    const original = await readWorkingBlock(
        async () => baseline,
        [edits[1], { kind: "select-stored-version", blockId: 1, version: 1 }],
        1,
    )
    assert.equal(original?.document, "Manual original.")
    assert.deepEqual(baseline, before)
    assert.deepEqual(edits, savedEdits)
})

test("staged command selection excludes pending versions and rejects invalid summary changes", async (t) => {
    const h = await createHousekeepingHarness(t)
    await commitBlock(h)
    const baseline = structuredClone(h.ctx.state.prune.messages.blocksById.get(1)!)
    baseline.summaryVersions = ["Stored rewrite."]
    baseline.activeVersionIndex = 2
    const before = structuredClone(baseline)
    for (const version of [3, -1]) {
        await assert.rejects(
            readWorkingBlock(
                async () => baseline,
                [
                    { kind: "append-summary", blockId: 1, text: " Pending." },
                    { kind: "select-stored-version", blockId: 1, version },
                ],
                1,
            ),
            /does not exist|Invalid version/,
        )
    }
    await assert.rejects(
        readWorkingBlock(
            async () => baseline,
            [{ kind: "add-summary-version", blockId: 1, document: "   " }],
            1,
        ),
        /Summary must not be empty/,
    )
    assert.deepEqual(baseline, before)
})
