import "./helpers/storage-env"
import assert from "node:assert/strict"
import test from "node:test"
import {
    createHousekeepingHarness,
    ordinaryMessage,
    stageBlock,
    visibleText,
} from "./helpers/housekeeping"
import { createSessionState } from "../lib/state"
import { normalizeV2History, type V2SessionMessage } from "../lib/v2-session"
import { buildSearchContext, resolveBoundaryIds } from "../lib/compress/search"
import {
    applyCompressionCreation,
    applyCompressionCreationMessages,
    applyCompressionState,
    resolveCompressionCreation,
} from "../lib/compress/state"

test("compress range requires housekeeping entry before staging", async (t) => {
    const h = await createHousekeepingHarness(t, { mode: "range" })

    await assert.rejects(
        stageBlock(h),
        /enter_housekeeping|enter.*housekeeping|housekeeping.*mode/i,
    )
    const context = visibleText(await h.render())
    assert.match(context, /Investigate the parser boundary\./)
    assert.match(context, /The parser accepts an empty record\./)
    await assert.rejects(h.versions(), /block.*1.*not found/i)

    await h.enter()
    assert.match(await stageBlock(h), /stag/i)
    await h.leave()
    assert.match(visibleText(await h.render()), /Parser findings\./)
    h.assertSessionReads()
})

test("compress range stages a receipt and replaces source context only on leave", async (t) => {
    const h = await createHousekeepingHarness(t, { mode: "range" })
    const entry = await h.enter()
    assert.match(entry, /m0001/)
    assert.match(entry, /m0004/)

    const receipt = await stageBlock(h, "Parser accepts empty records.")
    assert.match(receipt, /stag/i)
    assert.match(receipt, /2 messages/i)
    assert.match(await h.versions(1, 1), /Parser accepts empty records\./)
    const staged = await h.render()
    assert.match(
        visibleText(staged.filter((message) => message.info.id === "source-1")),
        /Investigate the parser boundary\./,
    )
    assert.match(
        visibleText(staged.filter((message) => message.info.id === "source-2")),
        /The parser accepts an empty record\./,
    )
    assert.doesNotMatch(
        visibleText(
            staged.filter((message) => !message.parts.some((part) => part.type === "tool")),
        ),
        /Parser accepts empty records\./,
    )

    await h.leave()
    const committed = visibleText(await h.render())
    assert.match(committed, /Parser accepts empty records\./)
    assert.doesNotMatch(
        committed,
        /Investigate the parser boundary\.|The parser accepts an empty record\./,
    )
    assert.match(committed, /Keep the newline constraint\./)
    assert.match(committed, /Use the documented parser API\./)
    h.assertSessionReads()
})

test("entry freezes an ordinary prefix in the same message as its boundary call", async (t) => {
    const h = await createHousekeepingHarness(t)
    const boundaryMessage = h.history[0]!
    const entry = await h.run(
        "enter_housekeeping",
        {},
        {
            messageID: boundaryMessage.info.id,
            callID: "mixed-entry",
        },
    )
    assert.match(entry, /m0001/)
    assert.match(await stageBlock(h, "Mixed-boundary source summary.", "m0001", "m0001"), /stag/i)
    assert.match(
        await h.run("recall_compressed", { action: "get", messageId: "m0001" }),
        /Investigate the parser boundary\./,
    )
    await h.leave()
    const rendered = await h.render()
    const text = visibleText(rendered)
    assert.equal(text.match(/Mixed-boundary source summary\./g)?.length, 1)
    assert.doesNotMatch(text, /Investigate the parser boundary\./)
    const tools = rendered
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "tool")
    const entryPart = tools.find((part) => part.callID === "mixed-entry")
    const leavePart = tools.find((part) => part.tool === "leave_housekeeping")
    assert.ok(entryPart?.state.status === "completed" && entryPart.state.output.length > 0)
    assert.ok(leavePart?.state.status === "completed" && leavePart.state.output.length > 0)
    const alias = h.ctx.state.messageIds.byRawId.get(boundaryMessage.info.id)
    assert.ok(alias)
    const ordinaryTag = new RegExp(`<dcp-message-id[^>]*>${alias}</dcp-message-id>`)
    assert.doesNotMatch(entryPart.state.output, ordinaryTag)
    assert.doesNotMatch(leavePart.state.output, ordinaryTag)
})

test("compress range preserves protected prompt information in draft and committed summaries", async (t) => {
    const sessionID = "ses_range_protect_tag"
    const h = await createHousekeepingHarness(t, {
        mode: "range",
        messages: [
            ordinaryMessage(
                sessionID,
                "request",
                "user",
                "Investigate the release. <protect>Keep the npm publish token note.</protect>",
            ),
            ordinaryMessage(sessionID, "finding", "assistant", "I checked it"),
        ],
        configure(config) {
            config.compress.protectTags = true
        },
    })
    await h.enter()
    await stageBlock(h, "Captured release investigation.")
    const draft = await h.versions(1, 1)
    assert.match(
        draft,
        /The following protected prompt information was included in this conversation verbatim:/,
    )
    assert.match(draft, /Keep the npm publish token note\./)
    await h.leave()
    const context = visibleText(await h.render())
    assert.match(context, /Captured release investigation\./)
    assert.match(context, /Keep the npm publish token note\./)
    assert.doesNotMatch(context, /I checked it/)
    h.assertSessionReads()
})

for (const multipart of [false, true]) {
    for (const enabled of [true, false]) {
        test(`compress range ${enabled ? "retains" : "does not append"} ${multipart ? "V2 multipart" : "single-part"} user text verbatim when publishing`, async (t) => {
            const sessionID = `ses_range_user_text_${multipart}_${enabled}`
            const request = "  Investigate the parser boundary.\nNever publish without review."
            const skillTexts = ["Report skill instructions.", "Release skill instructions."]
            const attachment = "\n\nAttached file: constraint.txt\n\nKeep the review gate."
            const v2Messages: V2SessionMessage[] = [
                {
                    id: "request",
                    type: "user",
                    text: request,
                    skills: skillTexts.map((text, index) => ({
                        id: `skill-${index}`,
                        name: `Skill ${index}`,
                        text,
                    })),
                    files: [
                        {
                            mime: "image/png",
                            source: { type: "inline" },
                            data: Buffer.from("NON_TEXT_IMAGE_PAYLOAD").toString("base64"),
                        },
                        {
                            mime: "text/plain",
                            source: { type: "inline" },
                            name: "constraint.txt",
                            data: Buffer.from("Keep the review gate.").toString("base64"),
                        },
                    ],
                },
            ]
            const messages = multipart
                ? normalizeV2History(v2Messages, sessionID)
                : [ordinaryMessage(sessionID, "request", "user", request)]
            if (multipart)
                messages[0]!.parts.splice(
                    1,
                    0,
                    ...ordinaryMessage(sessionID, "blank", "user", " \n").parts,
                )
            messages.push(
                ordinaryMessage(
                    sessionID,
                    "finding",
                    "assistant",
                    "The parser accepts an empty record.",
                ),
            )
            const original = structuredClone(messages)
            const h = await createHousekeepingHarness(t, {
                mode: "range",
                messages,
                configure(config) {
                    config.compress.protectUserMessages = enabled
                },
            })
            await h.enter()
            await stageBlock(h)
            const draft = await h.versions(1, 1)
            await h.leave()
            const context = visibleText(await h.render())
            const preserved = multipart ? [...skillTexts, request, attachment] : [request]
            for (const text of [draft, context]) {
                if (enabled) {
                    assert.ok(
                        text.includes(
                            "The following user messages were sent in this conversation verbatim:\n" +
                                preserved.join("\n"),
                        ),
                        text,
                    )
                } else {
                    assert.doesNotMatch(text, /The following user messages were sent/)
                    for (const part of preserved) assert.ok(!text.includes(part))
                }
                assert.match(text, /Parser findings\./)
                assert.doesNotMatch(
                    text,
                    /The parser accepts an empty record\.|NON_TEXT_IMAGE_PAYLOAD/,
                )
            }
            assert.deepEqual(h.history.slice(0, original.length), original)
            h.assertSessionReads()
        })
    }
}

test("compress range batches notifications at leave rather than staging", async (t) => {
    const h = await createHousekeepingHarness(t, {
        mode: "range",
        configure(config) {
            config.pruneNotification = "detailed"
            config.pruneNotificationType = "toast"
        },
    })
    const showToast = t.mock.fn(async (_input: { body: { message: string } }) => {})
    Object.assign(h.client, { tui: { showToast } })
    await h.enter()
    assert.match(
        await h.run("compress", {
            topic: "Batch stale notes",
            content: [
                { startId: "m0001", endId: "m0001", summary: "Initial parser request." },
                { startId: "m0002", endId: "m0002", summary: "Empty records are accepted." },
            ],
        }),
        /stag/i,
    )
    assert.equal(showToast.mock.callCount(), 0)
    assert.match(await h.versions(1, 1), /Initial parser request\./)
    assert.match(await h.versions(2, 1), /Empty records are accepted\./)

    await h.leave()
    assert.equal(showToast.mock.callCount(), 1)
    const notification = showToast.mock.calls[0].arguments[0].body.message
    assert.match(notification, /▣ DCP \| -[^,\n]+ removed, \+[^\s\n]+ summary/)
    assert.match(notification, /Compression #1/)
    assert.match(notification, /Topic: Batch stale notes/)
    assert.match(notification, /Items: 2 messages/)
    const context = visibleText(await h.render())
    assert.match(context, /Initial parser request\./)
    assert.match(context, /Empty records are accepted\./)
    assert.doesNotMatch(
        context,
        /Investigate the parser boundary\.|The parser accepts an empty record\./,
    )
    h.assertSessionReads()
})

test("compress range rejects overlapping batches without losing earlier staged work", async (t) => {
    const h = await createHousekeepingHarness(t, { mode: "range" })
    await h.enter()
    await stageBlock(h, "Keep this staged parser summary.", "m0001", "m0001")
    await assert.rejects(
        h.run("compress", {
            topic: "Overlapping ranges",
            content: [
                { startId: "m0002", endId: "m0003", summary: "Rejected wider summary." },
                { startId: "m0003", endId: "m0004", summary: "Rejected overlapping summary." },
            ],
        }),
        /Overlapping ranges cannot be compressed in the same batch/,
    )
    assert.match(await h.versions(1, 1), /Keep this staged parser summary\./)
    await assert.rejects(h.versions(2), /block.*2.*not found/i)
    await h.leave()
    const context = visibleText(await h.render())
    assert.match(context, /Keep this staged parser summary\./)
    assert.match(context, /The parser accepts an empty record\./)
    assert.match(context, /Keep the newline constraint\./)
    assert.match(context, /Use the documented parser API\./)
    assert.doesNotMatch(context, /Rejected wider summary|Rejected overlapping summary/)
    h.assertSessionReads()
})

test("later range compression can consume a block created in the same draft", async (t) => {
    const h = await createHousekeepingHarness(t, { mode: "range" })
    await h.enter()
    await stageBlock(h, "Initial staged findings.")
    assert.match(
        await stageBlock(h, "Combined parser and newline findings.", "b1", "m0004"),
        /stag/i,
    )
    assert.match(await h.versions(2, 1), /Combined parser and newline findings\./)
    const staged = await h.render()
    assert.match(
        visibleText(staged.filter((message) => message.info.id === "source-1")),
        /Investigate the parser boundary\./,
    )
    assert.match(
        visibleText(staged.filter((message) => message.info.id === "source-4")),
        /Use the documented parser API\./,
    )
    await h.leave()
    const context = visibleText(await h.render())
    assert.match(context, /Combined parser and newline findings\./)
    assert.doesNotMatch(
        context,
        /Initial staged findings\.|Investigate the parser boundary\.|Use the documented parser API\./,
    )
    h.assertSessionReads()
})

for (const { startId, endId, error } of [
    { startId: "source-1", endId: "m0002", error: /startId.*invalid/i },
    { startId: "m0001", endId: "m9999", error: /m9999.*not available|m9999.*not found/i },
    { startId: "b999", endId: "m0004", error: /b999.*not available|b999.*not found/i },
    { startId: "m0004", endId: "m0002", error: /appears after|before end|reversed/i },
]) {
    test(`compress range rejects ${startId}..${endId} without partially staging its batch`, async (t) => {
        const h = await createHousekeepingHarness(t, { mode: "range" })
        await h.enter()
        await assert.rejects(
            h.run("compress", {
                topic: "Invalid boundaries",
                content: [
                    { startId: "m0001", endId: "m0001", summary: "Must not partially stage." },
                    { startId, endId, summary: "Invalid range summary." },
                ],
            }),
            error,
        )
        await assert.rejects(h.versions(), /block.*1.*not found/i)
        await h.leave({ force: true })
        const context = visibleText(await h.render())
        assert.match(context, /Investigate the parser boundary\./)
        assert.match(context, /Use the documented parser API\./)
        assert.doesNotMatch(context, /Must not partially stage\.|Invalid range summary\./)
        h.assertSessionReads()
    })
}

test("range minimum-token rejection leaves the whole batch unstaged and permits a valid retry", async (t) => {
    const sessionID = "ses_range_min_tokens"
    const h = await createHousekeepingHarness(t, {
        mode: "range",
        messages: [
            ordinaryMessage(
                sessionID,
                "long-request",
                "user",
                "The parser accepts one record per line. ".repeat(100),
            ),
            ordinaryMessage(sessionID, "short-finding", "assistant", "Short finding."),
        ],
        configure(config) {
            config.compress.minCompressTokens = 100
        },
    })
    await h.enter()
    await assert.rejects(
        h.run("compress", {
            topic: "Minimum tokens",
            content: [
                { startId: "m0001", endId: "m0001", summary: "Rejected batch fragment." },
                { startId: "m0002", endId: "m0002", summary: "Too small." },
            ],
        }),
        /only.*tokens|small fragment/i,
    )
    await assert.rejects(h.versions(), /block.*1.*not found/i)
    assert.match(await stageBlock(h, "One record per line.", "m0001", "m0001"), /stag/i)
    await h.leave()
    const context = visibleText(await h.render())
    assert.match(context, /One record per line\./)
    assert.match(context, /Short finding\./)
    assert.doesNotMatch(
        context,
        /Rejected batch fragment\.|The parser accepts one record per line\./,
    )
    h.assertSessionReads()
})

test("range compression asks host permission with the session read arguments intact", async (t) => {
    const h = await createHousekeepingHarness(t, { mode: "range", permission: "ask" })
    await h.enter()
    const callsBefore = h.ask.mock.callCount()
    await stageBlock(h)
    assert.ok(h.ask.mock.callCount() > callsBefore)
    assert.deepEqual(h.ask.mock.calls[callsBefore].arguments[0], {
        permission: "compress",
        patterns: ["*"],
        always: ["*"],
        metadata: {},
    })
    assert.deepEqual(h.client.session.messages.mock.calls.at(-1)?.arguments[0], {
        path: { id: h.sessionID },
    })
    await h.leave()
    h.assertSessionReads()
})

test("range compression preserves staged work after host permission rejection", async (t) => {
    const h = await createHousekeepingHarness(t, { mode: "range", permission: "ask" })
    await h.enter()
    await stageBlock(h, "Earlier allowed range summary.", "m0001", "m0001")
    const callsBefore = h.ask.mock.callCount()
    h.ask.mock.mockImplementationOnce(async () => {
        throw new Error("Host denied compression")
    })

    await assert.rejects(
        stageBlock(h, "Denied range summary.", "m0002", "m0002"),
        /Host denied compression/,
    )
    assert.deepEqual(h.ask.mock.calls[callsBefore].arguments[0], {
        permission: "compress",
        patterns: ["*"],
        always: ["*"],
        metadata: {},
    })
    assert.match(await h.versions(1, 1), /Earlier allowed range summary\./)
    await assert.rejects(h.versions(2), /block.*2.*not found/i)

    assert.match(await stageBlock(h, "Successful retry range summary.", "m0003", "m0003"), /stag/i)
    await h.leave()
    const context = visibleText(await h.render())
    assert.match(context, /Earlier allowed range summary\./)
    assert.match(context, /Successful retry range summary\./)
    assert.doesNotMatch(context, /Denied range summary\./)
    h.assertSessionReads()
})

test("range minimum-token checks exclude a large completed housekeeping interior", async (t) => {
    const h = await createHousekeepingHarness(t, {
        mode: "range",
        configure(config) {
            config.compress.minCompressTokens = 1000
        },
    })
    await h.enter()
    h.addText("large-private-note", "Private maintenance investigation detail. ".repeat(1000))
    await h.leave({ force: true })
    h.addText("source-5", "Small ordinary follow-up.", "user")
    await h.render()
    await h.enter()
    await assert.rejects(
        stageBlock(h, "Must remain unstaged.", "m0001", "m0005"),
        /only.*tokens|small fragment/i,
    )
    await assert.rejects(h.versions(), /block.*1.*not found/i)
    await h.leave({ force: true })
    const context = visibleText(await h.render())
    assert.match(context, /Investigate the parser boundary\./)
    assert.match(context, /Small ordinary follow-up\./)
    assert.doesNotMatch(
        context,
        /Private maintenance investigation detail\.|Must remain unstaged\./,
    )
    h.assertSessionReads()
})

test("range compression across completed housekeeping excludes protected working content", async (t) => {
    const h = await createHousekeepingHarness(t, {
        mode: "range",
        configure(config) {
            config.compress.protectTags = true
            config.compress.protectUserMessages = true
        },
    })
    await h.enter()
    h.addText("private-user-note", "<protect>HOUSEKEEPING_PRIVATE_RANGE</protect>", "user")
    await h.leave({ force: true })
    h.addText("source-5", "Outside after housekeeping.", "user")
    await h.render()
    await h.enter()
    await stageBlock(h, "Ordinary findings across the maintenance boundary.", "m0001", "m0005")
    const summary = await h.versions(1, 1)
    assert.match(summary, /Investigate the parser boundary\./)
    assert.match(summary, /Outside after housekeeping\./)
    assert.doesNotMatch(summary, /HOUSEKEEPING_PRIVATE_RANGE/)
    await h.leave()
    assert.doesNotMatch(visibleText(await h.render()), /HOUSEKEEPING_PRIVATE_RANGE/)
    h.assertSessionReads()
})

test("compression creation resolution does not apply a compression", () => {
    const state = createSessionState()
    state.stats.pruneTokenCounter = 7
    state.prune.messages.byMessageId.set("m1", {
        tokenCount: 20,
        allBlockIds: [],
        activeBlockIds: [],
    })
    const selection = {
        startReference: { kind: "message" as const, rawIndex: 0, messageId: "m1" },
        endReference: { kind: "message" as const, rawIndex: 1, messageId: "m2" },
        messageIds: ["m1", "m2"],
        messageTokenById: new Map([
            ["m1", 10],
            ["m2", 30],
        ]),
        toolIds: ["t1"],
    }
    const initialClone = structuredClone(state)
    const before = structuredClone(state)

    const creation = resolveCompressionCreation(
        state.prune.messages,
        state.stats.pruneTokenCounter,
        {
            topic: "creation topic",
            batchTopic: "creation batch",
            startId: "m1",
            endId: "m2",
            mode: "range",
            runId: 1,
            compressMessageId: "cm-1",
            compressCallId: "call-1",
            summaryTokens: 5,
        },
        selection,
        "anchor-1",
        1,
        "resolved summary",
        [],
        123,
    )

    assert.deepEqual(state, before)
    assert.equal(creation.block.blockId, 1)
    assert.equal(creation.block.runId, 1)
    assert.equal(creation.block.createdAt, 123)
    assert.equal(creation.block.anchorMessageId, "anchor-1")
    assert.equal(creation.block.compressMessageId, "cm-1")
    assert.equal(creation.block.compressCallId, "call-1")
    assert.equal(creation.block.compressedTokens, 50)
    assert.deepEqual(creation.block.directMessageIds, ["m1", "m2"])
    assert.deepEqual(creation.block.directToolIds, ["t1"])
    assert.deepEqual(creation.block.effectiveMessageIds, ["m1", "m2"])
    assert.deepEqual(creation.block.effectiveToolIds, ["t1"])
    assert.deepEqual(creation.selectedMessages, [
        { messageId: "m1", tokenCount: 20 },
        { messageId: "m2", tokenCount: 30 },
    ])
    assert.equal(creation.pruneTokens, 57)

    const appliedState = structuredClone(initialClone)
    const applied = applyCompressionCreation(appliedState, creation)

    const messages = structuredClone(initialClone.prune.messages)
    const queryResult = applyCompressionCreationMessages(messages, creation)
    assert.deepEqual(messages, appliedState.prune.messages)
    assert.deepEqual(queryResult, applied)
    assert.deepEqual(state, before)

    assert.deepEqual(appliedState.prune.messages.blocksById.get(1), creation.block)
    assert.deepEqual(appliedState.prune.messages.byMessageId.get("m1")?.activeBlockIds, [1])
    assert.deepEqual(appliedState.prune.messages.byMessageId.get("m2")?.activeBlockIds, [1])
    assert.deepEqual(appliedState.prune.messages.byMessageId.get("m1")?.allBlockIds, [1])
    assert.deepEqual(appliedState.prune.messages.byMessageId.get("m2")?.allBlockIds, [1])
    assert.equal(appliedState.stats.totalPruneTokens, 57)
    assert.equal(appliedState.stats.pruneTokenCounter, 0)
    assert.equal(applied.compressedTokens, 50)
    assert.deepEqual(applied.messageIds, ["m1", "m2"])
    assert.deepEqual(applied.newlyCompressedMessageIds, ["m1", "m2"])
    assert.deepEqual(applied.newlyCompressedToolIds, ["t1"])

    const appliedBlock = appliedState.prune.messages.blocksById.get(1)!
    appliedBlock.directMessageIds.push("mutated")
    appliedBlock.directToolIds.push("mutated")
    appliedBlock.effectiveMessageIds.push("mutated")
    appliedBlock.effectiveToolIds.push("mutated")
    appliedBlock.consumedBlockIds.push(99)
    applied.messageIds.push("mutated")
    applied.newlyCompressedMessageIds.push("mutated")
    applied.newlyCompressedToolIds.push("mutated")

    assert.deepEqual(creation.block.directMessageIds, ["m1", "m2"])
    assert.deepEqual(creation.block.directToolIds, ["t1"])
    assert.deepEqual(creation.block.effectiveMessageIds, ["m1", "m2"])
    assert.deepEqual(creation.block.effectiveToolIds, ["t1"])
    assert.deepEqual(creation.block.consumedBlockIds, [])
    assert.deepEqual(creation.selectedMessages, [
        { messageId: "m1", tokenCount: 20 },
        { messageId: "m2", tokenCount: 30 },
    ])
})

test("compression creation preserves consumed coverage and overlap policy", async () => {
    const state = createSessionState()
    const seedSelection = {
        startReference: { kind: "message" as const, rawIndex: 0, messageId: "m1" },
        endReference: { kind: "message" as const, rawIndex: 0, messageId: "m1" },
        messageIds: ["m1"],
        messageTokenById: new Map([["m1", 10]]),
        toolIds: ["t1"],
    }
    applyCompressionState(
        state,
        {
            topic: "seed topic",
            batchTopic: "seed batch",
            startId: "m1",
            endId: "m1",
            mode: "range",
            runId: 1,
            compressMessageId: "seed-cm",
            compressCallId: "seed-call",
            summaryTokens: 5,
        },
        seedSelection,
        "m1",
        1,
        "seed summary",
        [],
    )

    const selection = {
        startReference: { kind: "message" as const, rawIndex: 1, messageId: "m2" },
        endReference: { kind: "message" as const, rawIndex: 1, messageId: "m2" },
        messageIds: ["m2"],
        messageTokenById: new Map([["m2", 30]]),
        toolIds: ["t2"],
    }
    const before = structuredClone(state)

    const creation = resolveCompressionCreation(
        state.prune.messages,
        state.stats.pruneTokenCounter,
        {
            topic: "combined topic",
            batchTopic: "combined batch",
            startId: "m2",
            endId: "m2",
            mode: "range",
            runId: 2,
            compressMessageId: "combined-cm",
            compressCallId: "combined-call",
            summaryTokens: 6,
        },
        selection,
        "m2",
        2,
        "combined summary",
        [1, 1, 0, -1, 99],
        456,
    )

    assert.deepEqual(state, before)
    assert.deepEqual([...creation.block.effectiveMessageIds].sort(), ["m1", "m2"])
    assert.deepEqual([...creation.block.effectiveToolIds].sort(), ["t1", "t2"])
    assert.deepEqual(creation.block.consumedBlockIds, [1, 99])
    assert.deepEqual(creation.block.includedBlockIds, [1, 99])
    assert.equal(state.prune.messages.blocksById.has(99), false)
    assert.deepEqual(creation.block.directToolIds, ["t2"])

    applyCompressionCreation(state, creation)

    const messages = structuredClone(before.prune.messages)
    applyCompressionCreationMessages(messages, creation)
    assert.deepEqual(messages, state.prune.messages)

    const first = state.prune.messages.blocksById.get(1)!
    const second = state.prune.messages.blocksById.get(2)!
    assert.equal(first.active, false)
    assert.equal(first.deactivatedAt, 456)
    assert.equal(second.active, true)
    assert.equal(state.prune.messages.activeBlockIds.has(1), false)
    assert.equal(state.prune.messages.activeBlockIds.has(2), true)

    const m1 = state.prune.messages.byMessageId.get("m1")!
    assert.deepEqual(m1.activeBlockIds, [2])
    assert.deepEqual(m1.allBlockIds, [1, 2])

    const rawMessages = [
        ordinaryMessage("search-inputs", "m1", "user", "First source."),
        ordinaryMessage("search-inputs", "m2", "assistant", "Second source."),
    ]
    const searchBefore = structuredClone({ messages, rawMessages })
    const messageRefs = new Map([
        ["m0001", "m1"],
        ["m0002", "m2"],
    ])
    const search = buildSearchContext(messages.blocksById, rawMessages)
    assert.deepEqual([...search.summaryByBlockId.keys()], [2])
    const boundaries = resolveBoundaryIds(search, messageRefs, "m0001", "b2")
    assert.equal(boundaries.startReference.messageId, "m1")
    assert.equal(boundaries.endReference.blockId, 2)
    assert.equal(boundaries.endReference.anchorMessageId, "m2")
    assert.throws(
        () => resolveBoundaryIds(search, messageRefs, "b1", "b2"),
        /startId b1 is not available/,
    )
    assert.deepEqual({ messages, rawMessages }, searchBefore)

    const overlapSelection = {
        startReference: { kind: "message" as const, rawIndex: 0, messageId: "m1" },
        endReference: { kind: "message" as const, rawIndex: 0, messageId: "m1" },
        messageIds: ["m1"],
        messageTokenById: new Map([["m1", 10]]),
        toolIds: [],
    }
    const afterApplication = structuredClone(state)

    assert.throws(
        () =>
            resolveCompressionCreation(
                state.prune.messages,
                state.stats.pruneTokenCounter,
                {
                    topic: "overlap topic",
                    batchTopic: "overlap batch",
                    startId: "m1",
                    endId: "m1",
                    mode: "range",
                    runId: 3,
                    compressMessageId: "overlap-cm",
                    compressCallId: "overlap-call",
                    summaryTokens: 4,
                },
                overlapSelection,
                "m1",
                3,
                "overlap summary",
                [],
                789,
            ),
        /Overlap with existing block b2 \(m2 → m2\)/,
    )
    assert.deepEqual(state, afterApplication)

    const { readCompressionMessages } = await import("../lib/housekeeping/compression")
    const entryBlocks = [...before.prune.messages.blocksById.values()]
    const edits = [
        { kind: "create-block" as const, ...creation },
        { kind: "expand-coverage" as const, blockId: 2, endId: "m3", messageIds: ["m3"] },
        { kind: "select-stored-version" as const, blockId: 2, version: 0 },
    ]
    const queryInputs = structuredClone({ measurements: before.prune.messages, entryBlocks, edits })
    const staged = await readCompressionMessages(before.prune.messages, 7, entryBlocks, edits)
    assert.equal(staged.messages.blocksById.get(1)?.active, false)
    assert.equal(staged.messages.blocksById.get(1)?.deactivatedAt, 456)
    assert.equal(staged.messages.blocksById.get(2)?.active, true)
    assert.equal(staged.messages.blocksById.get(2)?.activeVersionIndex, 0)
    assert.deepEqual(staged.messages.byMessageId.get("m1"), {
        tokenCount: 10,
        allBlockIds: [1, 2],
        activeBlockIds: [2],
    })
    assert.equal(staged.messages.byMessageId.get("m2")?.tokenCount, 30)
    assert.equal(staged.messages.byMessageId.get("m3")?.tokenCount, 0)
    assert.equal(staged.messages.nextBlockId, 3)
    assert.equal(staged.messages.nextRunId, 3)
    assert.equal(staged.pruneTokenCounter, 0)
    assert.deepEqual({ measurements: before.prune.messages, entryBlocks, edits }, queryInputs)

    const unchanged = await readCompressionMessages(state.prune.messages, 7, entryBlocks, [])
    assert.equal(unchanged.messages.blocksById.has(2), false)
    assert.equal(unchanged.messages.blocksById.get(1)?.active, true)
    assert.equal(unchanged.pruneTokenCounter, 7)
    const swept = await readCompressionMessages(before.prune.messages, 7, entryBlocks, [
        { kind: "prune-tools", tools: [{ callId: "t2", tokenCount: 3 }], pruneTokens: 10 },
    ])
    assert.equal(swept.pruneTokenCounter, 0)
    const savings = await readCompressionMessages(before.prune.messages, 7, entryBlocks, [
        { kind: "change-compression-savings", tokens: -5 },
    ])
    assert.equal(savings.pruneTokenCounter, 7)
})

test("compression creation applies saved resolution without reinterpretation", () => {
    const state = createSessionState()
    state.prune.messages.activeMessageIds = ["m1"]
    state.prune.messages.byMessageId.set("m1", {
        tokenCount: 20,
        allBlockIds: [],
        activeBlockIds: [],
    })

    const selection = {
        startReference: { kind: "message" as const, rawIndex: 0, messageId: "m1" },
        endReference: { kind: "message" as const, rawIndex: 1, messageId: "m2" },
        messageIds: ["m1", "m2"],
        messageTokenById: new Map([
            ["m1", 10],
            ["m2", 30],
        ]),
        toolIds: ["t1"],
    }

    const creation = resolveCompressionCreation(
        state.prune.messages,
        state.stats.pruneTokenCounter,
        {
            topic: "saved topic",
            batchTopic: "saved batch",
            startId: "m1",
            endId: "m2",
            mode: "range",
            runId: 1,
            compressMessageId: "saved-cm",
            compressCallId: "saved-call",
            summaryTokens: 5,
        },
        selection,
        "m1",
        1,
        "saved summary",
        [],
        789,
    )

    assert.deepEqual(selection.messageIds, ["m1"])
    assert.deepEqual(creation.block.effectiveMessageIds, ["m1"])
    assert.deepEqual(creation.selectedMessages, [{ messageId: "m1", tokenCount: 20 }])
    assert.equal(creation.block.createdAt, 789)
    assert.equal(creation.pruneTokens, 20)

    const applicationState = createSessionState()
    applicationState.prune.messages.activeMessageIds = ["m2"]
    applicationState.stats.pruneTokenCounter = 99

    const applied = applyCompressionCreation(applicationState, creation)

    const appliedBlock = applicationState.prune.messages.blocksById.get(1)!
    assert.equal(appliedBlock.createdAt, 789)
    assert.deepEqual(appliedBlock.effectiveMessageIds, ["m1"])
    assert.equal(appliedBlock.compressedTokens, 20)
    assert.deepEqual(applicationState.prune.messages.byMessageId.get("m1")?.activeBlockIds, [1])
    assert.equal(applicationState.stats.totalPruneTokens, 20)
    assert.equal(applicationState.stats.pruneTokenCounter, 0)
    assert.equal(applied.compressedTokens, 20)
    assert.deepEqual(applied.messageIds, ["m1"])
    assert.deepEqual(applied.newlyCompressedMessageIds, ["m1"])

    const offBranchState = createSessionState()
    offBranchState.prune.messages.activeMessageIds = ["m9"]
    const offBranchBefore = structuredClone(offBranchState)
    const offBranchSelection = {
        startReference: { kind: "message" as const, rawIndex: 0, messageId: "m1" },
        endReference: { kind: "message" as const, rawIndex: 1, messageId: "m2" },
        messageIds: ["m1", "m2"],
        messageTokenById: new Map([
            ["m1", 10],
            ["m2", 30],
        ]),
        toolIds: [],
    }

    assert.throws(
        () =>
            resolveCompressionCreation(
                offBranchState.prune.messages,
                offBranchState.stats.pruneTokenCounter,
                {
                    topic: "off branch topic",
                    batchTopic: "off branch batch",
                    startId: "m1",
                    endId: "m2",
                    mode: "range",
                    runId: 1,
                    compressMessageId: "off-cm",
                    compressCallId: "off-call",
                    summaryTokens: 5,
                },
                offBranchSelection,
                "m1",
                1,
                "off branch summary",
                [],
                999,
            ),
        /no messages on the active conversation branch/,
    )
    assert.deepEqual(offBranchState, offBranchBefore)
})
