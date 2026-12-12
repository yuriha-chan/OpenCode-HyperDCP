import { ignoredSender } from "./helpers/command-output"
import assert from "node:assert/strict"
import test from "node:test"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { mkdirSync, writeFileSync } from "node:fs"
import { handleEditFileCommand } from "../lib/commands/edit-file"
import { wrapCompressedSummary } from "../lib/compress/state"
import { createSessionState, type WithParts } from "../lib/state"
import type { CompressionBlock } from "../lib/state/types"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"
import { createHousekeepingHarness, stageBlock, visibleText } from "./helpers/housekeeping"

const testDataHome = join(tmpdir(), `opencode-dcp-edit-file-tests-${process.pid}`)
const testConfigHome = join(tmpdir(), `opencode-dcp-edit-file-config-tests-${process.pid}`)

process.env.XDG_DATA_HOME = testDataHome
process.env.XDG_CONFIG_HOME = testConfigHome

mkdirSync(testDataHome, { recursive: true })
mkdirSync(testConfigHome, { recursive: true })

function buildConfig(): PluginConfig {
    return {
        enabled: true,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: { enabled: true, protectedTools: [] },
        manualMode: { enabled: false, automaticStrategies: true },
        turnProtection: { enabled: false, turns: 4 },
        experimental: { allowSubAgents: false, customPrompts: false },
        protectedFilePatterns: [],
        compress: {
            mode: "range",
            permission: "allow",
            showCompression: false,
            maxContextLimit: 150000,
            minContextLimit: 50000,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
            protectedTools: [],
            protectTags: false,
            protectUserMessages: false,
            minCompressTokens: 0,
        },
        strategies: {
            deduplication: { enabled: true, protectedTools: [] },
            purgeErrors: { enabled: true, turns: 4, protectedTools: [] },
        },
    }
}

function textPart(messageID: string, sessionID: string, id: string, text: string) {
    return { id, messageID, sessionID, type: "text" as const, text }
}

function buildMessages(sessionID: string): WithParts[] {
    return [
        {
            info: {
                id: "msg-user-1",
                role: "user",
                sessionID,
                agent: "assistant",
                model: { providerID: "anthropic", modelID: "claude-test" },
                time: { created: 1 },
            } as WithParts["info"],
            parts: [textPart("msg-user-1", sessionID, "part-1", "Hello")],
        },
    ]
}

function makeClient() {
    const ignoredMessages: string[] = []
    return {
        client: {
            session: {
                messages: async () => ({ data: [] }),
                prompt: async ({ body }: { body: { parts: Array<{ text: string }> } }) => {
                    ignoredMessages.push(body.parts[0]?.text || "")
                },
            },
        },
        ignoredMessages,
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
        anchorMessageId: "msg-1",
        compressMessageId: "msg-1",
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [],
        effectiveToolIds: [],
        createdAt: 1,
        summary: "old summary",
        summaryVersions: [],
        activeVersionIndex: 1,
        ...overrides,
    }
}

function seedBlock(
    state: ReturnType<typeof createSessionState>,
    overrides?: Partial<CompressionBlock>,
) {
    const block = makeBlock(overrides ?? {})
    state.prune.messages.blocksById.set(block.blockId, block)
    return block
}

let fileCounter = 0
function writeTempFile(content: string): string {
    fileCounter += 1
    const path = join(tmpdir(), `opencode-dcp-edit-file-${process.pid}-${fileCounter}.txt`)
    writeFileSync(path, content, "utf-8")
    return path
}

for (const scenario of [
    { name: "outside housekeeping", housekeeping: false },
    { name: "inside housekeeping without an earlier buffer", housekeeping: true },
    { name: "inside housekeeping replacing an earlier buffer", housekeeping: true, prior: true },
    { name: "inside housekeeping followed by append", housekeeping: true, append: true },
    {
        name: "inside housekeeping replacing an earlier buffer then appending",
        housekeeping: true,
        prior: true,
        append: true,
    },
    {
        name: "inside housekeeping with repeated file replacement",
        housekeeping: true,
        repeat: true,
    },
]) {
    test(`/dcp edit-file publishes one new version ${scenario.name}`, async (t) => {
        const h = await createHousekeepingHarness(t)
        await h.enter()
        await stageBlock(h)
        await h.leave()
        if (scenario.housekeeping) {
            h.addText("file-edit-user", "Revise the parser summary.", "user")
            await h.enter()
            if (scenario.prior) {
                await h.run("edit_summary", {
                    blockId: 1,
                    oldString: "Parser findings.",
                    newString: "Stale buffered summary.",
                })
            }
        }
        const path = join(h.root, "summary.md")
        let expected = "Brand new summary\nsecond line"
        writeFileSync(path, wrapCompressedSummary(99, expected, "m0099"), "utf-8")
        const callsBefore = h.client.session.prompt.mock.callCount()

        await h.command(`edit-file 1 ${path}`)

        assert.equal(h.client.session.prompt.mock.callCount(), callsBefore + 1)
        const body = h.client.session.prompt.mock.calls.at(-1)!.arguments[0].body as {
            parts: Array<{ text: string; ignored: boolean }>
        }
        assert.equal(body.parts[0].ignored, true)
        if (scenario.housekeeping) {
            if (scenario.repeat) {
                expected = "Replacement file summary."
                writeFileSync(path, expected, "utf-8")
                await h.command(`edit-file 1 ${path}`)
            }
            if (scenario.append) {
                const addition = "\nAppended detail."
                await h.run("append_summary", { blockId: 1, text: addition })
                expected += addition
            }
            const draft = await h.versions()
            assert.match(draft, /1 version\(s\) available:/)
            assert.match(draft, /Pending edit buffer/)
            assert.ok(draft.includes(expected))
            assert.doesNotMatch(draft, /Stale buffered summary/)
            const summaries = (await h.render())
                .flatMap((message) => message.parts)
                .filter(
                    (part) =>
                        part.type === "text" &&
                        part.text.startsWith("[Compressed conversation section]"),
                )
            assert.equal(summaries.length, 1)
            const beforeCommit = summaries[0].type === "text" ? summaries[0].text : ""
            assert.match(beforeCommit, /Parser findings\./)
            assert.ok(!beforeCommit.includes(expected))
            assert.match(body.parts[0].text, /buffer.*updated/i)
            assert.doesNotMatch(body.parts[0].text, /now active/i)

            await h.leave({ force: true })
        } else {
            assert.match(body.parts[0].text, /v2 now active/i)
        }

        const published = await h.versions()
        assert.match(published, /2 version\(s\) available:/)
        assert.match(published, /Active version: v2/)
        assert.doesNotMatch(published, /Pending edit buffer/)
        assert.ok((await h.versions(1, 2)).endsWith(`\n\n${expected}`))
        assert.ok(visibleText(await h.render()).includes(expected))
        await h.restart()
        assert.equal(await h.versions(), published)
        assert.ok((await h.versions(1, 2)).endsWith(`\n\n${expected}`))
        h.assertSessionReads()
    })
}

test("/dcp edit-file appends on top of existing versions", async () => {
    const sessionID = `ses_edit_file_append_${Date.now()}`
    const state = createSessionState()
    state.sessionId = sessionID
    const block = seedBlock(state, { summaryVersions: ["previous rewrite"], activeVersionIndex: 2 })
    const logger = new Logger(false)
    const { client } = makeClient()
    const path = writeTempFile("third version")

    await handleEditFileCommand({
        sendMessage: ignoredSender(client, sessionID),
        state,
        logger,
        sessionId: sessionID,
        messages: buildMessages(sessionID),
        args: ["1", path],
    })

    assert.deepEqual(block.summaryVersions, ["previous rewrite", "third version"])
    assert.equal(block.activeVersionIndex, 3)
})

test("/dcp edit-file without arguments shows usage", async () => {
    const sessionID = `ses_edit_file_usage_${Date.now()}`
    const state = createSessionState()
    state.sessionId = sessionID
    const block = seedBlock(state)
    const logger = new Logger(false)
    const { client, ignoredMessages } = makeClient()

    await handleEditFileCommand({
        sendMessage: ignoredSender(client, sessionID),
        state,
        logger,
        sessionId: sessionID,
        messages: buildMessages(sessionID),
        args: [],
    })

    assert.equal(block.summaryVersions.length, 0)
    const output = ignoredMessages.pop() || ""
    assert.match(output, /usage/i)
})

test("/dcp edit-file reports a missing file", async () => {
    const sessionID = `ses_edit_file_missing_${Date.now()}`
    const state = createSessionState()
    state.sessionId = sessionID
    const block = seedBlock(state)
    const logger = new Logger(false)
    const { client, ignoredMessages } = makeClient()

    await handleEditFileCommand({
        sendMessage: ignoredSender(client, sessionID),
        state,
        logger,
        sessionId: sessionID,
        messages: buildMessages(sessionID),
        args: ["1", join(tmpdir(), `definitely-missing-${Date.now()}.txt`)],
    })

    assert.equal(block.summaryVersions.length, 0)
    const output = ignoredMessages.pop() || ""
    assert.match(output, /could not read/i)
})

test("/dcp edit-file rejects an empty file", async () => {
    const sessionID = `ses_edit_file_empty_${Date.now()}`
    const state = createSessionState()
    state.sessionId = sessionID
    const block = seedBlock(state)
    const logger = new Logger(false)
    const { client, ignoredMessages } = makeClient()
    const path = writeTempFile("   \n\t\n")

    await handleEditFileCommand({
        sendMessage: ignoredSender(client, sessionID),
        state,
        logger,
        sessionId: sessionID,
        messages: buildMessages(sessionID),
        args: ["1", path],
    })

    assert.equal(block.summaryVersions.length, 0)
    const output = ignoredMessages.pop() || ""
    assert.match(output, /empty/i)
})

test("/dcp edit-file rejects an invalid block id", async () => {
    const sessionID = `ses_edit_file_badid_${Date.now()}`
    const state = createSessionState()
    state.sessionId = sessionID
    seedBlock(state)
    const logger = new Logger(false)
    const { client, ignoredMessages } = makeClient()
    const path = writeTempFile("content")

    await handleEditFileCommand({
        sendMessage: ignoredSender(client, sessionID),
        state,
        logger,
        sessionId: sessionID,
        messages: buildMessages(sessionID),
        args: ["abc", path],
    })

    const output = ignoredMessages.pop() || ""
    assert.match(output, /compression number/i)
})

test("/dcp edit-file reports an unknown block", async () => {
    const sessionID = `ses_edit_file_unknown_${Date.now()}`
    const state = createSessionState()
    state.sessionId = sessionID
    seedBlock(state, { blockId: 1 })
    const logger = new Logger(false)
    const { client, ignoredMessages } = makeClient()
    const path = writeTempFile("content")

    await handleEditFileCommand({
        sendMessage: ignoredSender(client, sessionID),
        state,
        logger,
        sessionId: sessionID,
        messages: buildMessages(sessionID),
        args: ["99", path],
    })

    const output = ignoredMessages.pop() || ""
    assert.match(output, /does not exist/i)
})
