import "./helpers/storage-env"
import assert from "node:assert/strict"
import fsPromises, { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import test from "node:test"
import { tool } from "@opencode-ai/plugin"
import { getConfig, getInvalidConfigKeys, validateConfigTypes } from "../lib/config"
import { STORAGE_DIR, getSessionFilePath } from "../lib/paths"
import { resolveProtectedTool } from "../lib/protected-tools"
import { createLeaveHousekeepingTool } from "../lib/housekeeping/tools"
import { createHousekeepingRepository } from "../lib/housekeeping/repository"
import { readHousekeepingEntry, readStagedMemo } from "../lib/housekeeping/reads"
import { createEditMemoTool } from "../lib/set-memo"
import { saveSessionStateStrict, type PersistedSessionState } from "../lib/state/persistence"
import { readHousekeepingDraft } from "../lib/state/housekeeping-draft-store"
import { sessionDirectory } from "../lib/state/housekeeping-files"
import { createSessionState, type WithParts } from "../lib/state"
import {
    createHousekeepingHarness,
    ordinaryMessage,
    stageBlock,
    visibleText,
    type HousekeepingHarness,
} from "./helpers/housekeeping"

async function readPersistedFixture(sessionID: string): Promise<PersistedSessionState> {
    return JSON.parse(
        await readFile(getSessionFilePath(sessionID), "utf-8"),
    ) as PersistedSessionState
}

async function writePersistedFixture(sessionID: string, fixture: PersistedSessionState) {
    await writeFile(getSessionFilePath(sessionID), JSON.stringify(fixture), "utf-8")
}

async function memoWithStagedChanges(h: Awaited<ReturnType<typeof createHousekeepingHarness>>) {
    const entry = await readHousekeepingEntry(h.ctx.state)
    assert.ok(entry)
    assert.ok(h.ctx.state.housekeeping)
    return readStagedMemo(entry, h.ctx.state.housekeeping.staging)
}

async function assertLeaveGuardRejects(
    h: Awaited<ReturnType<typeof createHousekeepingHarness>>,
    action: () => Promise<unknown>,
): Promise<void> {
    const manifestBefore = await readPersistedFixture(h.sessionID)
    const workspace = h.ctx.state.housekeeping
    assert.ok(workspace)
    const repository = createHousekeepingRepository()
    const stagingBefore = await repository.readCheckpoint(h.sessionID, workspace.reference)
    const memoBefore = await h.readMemo()

    await assert.rejects(action, (error) => {
        const message = error instanceof Error ? error.message : String(error)
        assert.ok(message.includes("You must finish the compression plan"))
        assert.ok(message.includes("force=true"))
        return true
    })

    assert.deepEqual(await readPersistedFixture(h.sessionID), manifestBefore)
    assert.deepEqual(
        await repository.readCheckpoint(h.sessionID, workspace.reference),
        stagingBefore,
    )
    assert.equal(await h.readMemo(), memoBefore)
    assert.equal(h.ctx.state.housekeeping?.reference.episodeId, workspace.reference.episodeId)
}

function messageForPart(h: HousekeepingHarness, messageID: string): WithParts {
    let message = h.history.find((entry) => entry.info.id === messageID)
    if (!message) {
        message = ordinaryMessage(h.sessionID, messageID, "assistant", "")
        message.parts = []
        h.history.push(message)
    }
    return message
}

function appendCompletedToolPart(
    h: HousekeepingHarness,
    messageID: string,
    toolName: string,
    callID: string,
    input: Record<string, unknown> = {},
): void {
    messageForPart(h, messageID).parts.push({
        id: `part-${callID}`,
        messageID,
        sessionID: h.sessionID,
        type: "tool",
        tool: toolName,
        callID,
        state: {
            status: "completed",
            input,
            output: `${toolName} completed`,
            title: toolName,
            metadata: {},
            time: { start: 1, end: 2 },
        },
    } as WithParts["parts"][number])
}

function appendReasoningPart(h: HousekeepingHarness, messageID: string, text: string): void {
    messageForPart(h, messageID).parts.push({
        id: `part-${messageID}-reasoning`,
        messageID,
        sessionID: h.sessionID,
        type: "reasoning",
        text,
        time: { start: 1, end: 2 },
    } as WithParts["parts"][number])
}

function assertReentryRejected(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error)
    assert.match(message, /ordinary tool/i)
    assert.match(message, /(new )?user message/i)
    return true
}

test("enter returns existing uncovered ranges and actionable housekeeping guidance", async (t) => {
    const h = await createHousekeepingHarness(t)
    const guidance = await h.enter()

    assert.match(guidance, /m0001[\s\S]*m0004/)
    assert.match(guidance, /4 messages/)
    assert.match(guidance, /Eligible messages: 4; estimated tokens: \d+\./)
    assert.match(
        guidance,
        /UNCOVERED MESSAGE RANGES[^\n]*\n(?:- [^\n]*\n)+\nThese messages are already in your context; do not recall them\.\n\nEligible messages:/,
    )
    for (const name of ["compress", "edit_memo", "read_memo", "leave_housekeeping"]) {
        assert.ok(guidance.includes(name), `guidance must describe ${name}`)
    }
    assert.match(guidance, /stag|draft|accumulat/i)
    assert.match(guidance, /block|restrict/i)
    assert.doesNotMatch(guidance, /save_summary/)
    h.assertSessionReads()
})

test("entry with no remaining eligible messages returns guidance and an empty range result", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h, "All parser findings.", "m0001", "m0004")
    await h.leave()

    // Ignored user input permits entry but is not a compression target.
    h.addText("next-pass-user", "Inspect the completed compression.", "user")
    const userPart = h.history.at(-1)!.parts[0]
    assert.equal(userPart.type, "text")
    if (userPart.type === "text") userPart.ignored = true
    const guidance = await h.enter()

    assert.match(guidance, /no.*(uncovered|eligible)|(?:uncovered|eligible).*none/i)
    assert.match(guidance, /leave_housekeeping/)
    assert.doesNotMatch(guidance, /m0001\s*→\s*m0004/)
    assert.match(guidance, /Eligible messages: 0; estimated tokens: 0\./)
    await h.leave({ force: true })
    h.assertSessionReads()
})

test("entry counts only the messages in its remaining uncovered ranges", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h, "Earlier parser findings.", "m0001", "m0002")
    await h.leave()

    h.addText("next-pass-user", "Review the remaining parser findings.", "user")
    const guidance = await h.enter()

    assert.match(guidance, /m0003\s*→\s*m0005: 3 messages/)
    assert.match(guidance, /Eligible messages: 3; estimated tokens: \d+\./)
    await h.leave({ force: true })
    h.assertSessionReads()
})

test("recursive entry rejects without replacing an accumulated memo", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Keep this draft."] })

    await h.guard("enter_housekeeping")
    await assert.rejects(h.enter(), /already|recursive|active/i)

    assert.equal(await h.readMemo(), "Keep this draft.")
    await h.leave({ force: true })
    assert.equal(await h.readMemo(), "Keep this draft.")
    h.addText("next-pass-user", "Inspect the committed memo.", "user")
    await h.enter()
    await h.leave({ force: true })
    h.assertSessionReads()
})

test("required mode cannot be bypassed when an older config omits housekeeping settings", async (t) => {
    const h = await createHousekeepingHarness(t)
    h.config.housekeeping = undefined as never
    await assert.rejects(
        h.run("edit_memo", { action: "append", textItems: ["Must stay committed."] }),
        /enter_housekeeping/i,
    )
    assert.equal(await h.readMemo(), "(memo is empty)")
})

test("leave outside housekeeping rejects and normal tool execution remains available", async (t) => {
    const h = await createHousekeepingHarness(t)
    await assert.rejects(h.leave(), /not.*housekeeping|enter_housekeeping|no.*active/i)
    await h.guard("read", { filePath: "example.ts" })
    assert.equal(await h.readMemo(), "(memo is empty)")
})

test("tool-before session switching reloads each session's housekeeping access", async (t) => {
    const state = createSessionState()
    const first = await createHousekeepingHarness(t, { sharedState: state })
    await first.enter()
    await first.run("edit_memo", { action: "append", textItems: ["First session draft."] })

    const second = await createHousekeepingHarness(t, {
        sharedState: state,
        messages: [ordinaryMessage("ses_second", "second-user", "user", "Ordinary session.")],
    })
    await second.guard("read", { filePath: "example.ts" })

    await assert.rejects(first.guard("read", { filePath: "example.ts" }), /housekeeping/i)
    assert.equal(await first.readMemo(), "First session draft.")
    first.assertSessionReads()
    second.assertSessionReads()
})

test("leaving an empty transaction with force succeeds once and permits another independent transaction", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    const receipt = await h.leave({ force: true })
    assert.match(receipt, /left|leave|complete|committ|applied/i)
    assert.ok(receipt.includes("omitted from the model’s context"))
    assert.ok(receipt.includes("does not indicate that no compression occurred"))
    assert.ok(receipt.includes("or that compression happened automatically"))
    await assert.rejects(h.leave(), /not.*housekeeping|enter_housekeeping|no.*active/i)
    h.addText("next-pass-user", "Start another independent maintenance pass.", "user")
    await h.enter()
    await h.guard("read_memo")
    await h.leave({ force: true })
    await h.guard("read")
    h.assertSessionReads()
})

test("leave reports an unchanged previously committed nested memo", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", {
        action: "append",
        topics: [{ topicTitle: "Plan", topics: [{ topicTitle: "Nested", textItems: ["keep"] }] }],
    })
    await h.leave({ force: true })

    h.addText("next-pass-user", "Inspect the nested memo without changing it.", "user")
    await h.enter()
    const receipt = await h.leave({ force: true })

    assert.match(receipt, /memo unchanged/i)
    const expectedMemo = "# Plan\n## Nested\nkeep"
    assert.equal(await h.readMemo(), expectedMemo)
    const memoInjections = (await h.render())
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text" && part.text.startsWith("[Memo]\n"))
        .map((part) => part.text)
    assert.deepEqual(memoInjections, [`[Memo]\n${expectedMemo}`])
    h.assertSessionReads()
})

test("leave reports an unchanged empty memo", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()

    const receipt = await h.leave({ force: true })

    assert.match(receipt, /memo unchanged/i)
    assert.equal(await h.readMemo(), "(memo is empty)")
    const memoInjections = (await h.render())
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text" && part.text.startsWith("[Memo]\n"))
        .map((part) => part.text)
    assert.deepEqual(memoInjections, [])
    h.assertSessionReads()
})

test("retrying identical boundary calls is idempotent while a distinct second entry rejects", async (t) => {
    const h = await createHousekeepingHarness(t)
    h.todo.mock.mockImplementation(async () => ({ data: [{ id: "todo-entry" }] }))
    const entryID = { callID: "enter-retry", messageID: "enter-retry-message" }
    const exitID = { callID: "leave-retry", messageID: "leave-retry-message" }
    const guidance = await h.run("enter_housekeeping", {}, entryID)
    assert.equal(await h.run("enter_housekeeping", {}, entryID), guidance)
    await assert.rejects(h.enter(), /already|recursive|active/i)
    await h.run("edit_memo", { action: "append", textItems: ["Exactly once."] })

    const receipt = await h.run("leave_housekeeping", { force: true }, exitID)

    assert.equal(await h.run("leave_housekeeping", {}, exitID), receipt)
    assert.equal(await h.run("enter_housekeeping", {}, entryID), guidance)
    assert.equal(await h.readMemo(), 'Exactly once.\n# Todo status\n[{"id":"todo-entry"}]')
    assert.equal(h.todo.mock.callCount(), 1)
    assert.deepEqual(h.todo.mock.calls[0].arguments[0], { path: { id: h.sessionID } })
    await assert.rejects(h.leave(), /not.*housekeeping|enter_housekeeping|no.*active/i)
    h.assertSessionReads()
})

for (const { name, prepare } of [
    {
        name: "an empty transaction",
        prepare: async (h: Awaited<ReturnType<typeof createHousekeepingHarness>>) => {
            await h.enter()
        },
    },
    {
        name: "a memo-only edit",
        prepare: async (h: Awaited<ReturnType<typeof createHousekeepingHarness>>) => {
            await h.enter()
            await h.run("edit_memo", { action: "append", textItems: ["Memo only."] })
        },
    },
    {
        name: "a summary-only edit",
        prepare: async (h: Awaited<ReturnType<typeof createHousekeepingHarness>>) => {
            await h.enter()
            await stageBlock(h)
            await h.leave()
            h.addText("next-pass-user", "Revise the parser summary.", "user")
            await h.enter()
            await h.run("edit_summary", {
                blockId: 1,
                oldString: "Parser findings.",
                newString: "Summary only.",
            })
        },
    },
    {
        name: "a read-only memo inspection",
        prepare: async (h: Awaited<ReturnType<typeof createHousekeepingHarness>>) => {
            await h.enter()
            await h.readMemo()
        },
    },
    {
        name: "a failed compression",
        prepare: async (h: Awaited<ReturnType<typeof createHousekeepingHarness>>) => {
            await h.enter()
            await assert.rejects(h.run("compress", {}))
        },
    },
]) {
    test(`leave guard rejects ${name} with guidance and no publication`, async (t) => {
        const h = await createHousekeepingHarness(t)
        await prepare(h)

        await assertLeaveGuardRejects(h, () => h.leave())
    })
}

test("leave guard rejects explicit force false and commits with force true", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Forced memo."] })

    await assertLeaveGuardRejects(h, () => h.leave({ force: false }))
    assert.equal(h.ctx.state.memo, null)
    const memoInjections = (await h.render())
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text" && part.text.startsWith("[Memo]\n"))
    assert.deepEqual(memoInjections, [])

    const receipt = await h.leave({ force: true })

    assert.match(receipt, /memo updated/i)
    assert.equal(h.ctx.state.housekeeping, null)
    assert.match(visibleText(await h.render()), /Forced memo\./)
    assert.equal(await h.readMemo(), "Forced memo.")
    h.assertSessionReads()
})

test("leave guard permits a transaction containing only a compression", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h)

    const receipt = await h.leave()

    assert.match(receipt, /Housekeeping complete/i)
    assert.equal(h.ctx.state.housekeeping, null)
    h.assertSessionReads()
})

test("leave guard permits a transaction containing only an expansion", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h)
    await h.leave()
    h.addText("next-pass-user", "Expand the parser findings.", "user")
    await h.enter()

    assert.match(await h.run("expand_block", { blockId: 1, endId: "m0004" }), /Expanded block 1/)
    const receipt = await h.leave()

    assert.match(receipt, /Housekeeping complete/i)
    assert.doesNotMatch(visibleText(await h.render()), /Use the documented parser API\./)
    h.assertSessionReads()
})

test("leave guard permits a transaction containing only a summary version toggle", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h)
    await h.leave()
    await h.command("autotoggle on")
    h.addText("next-pass-user", "Change the selected summary version.", "user")
    await h.enter()

    assert.match(
        await h.run("toggle_summary_version", { blockId: 1, version: 0 }),
        /summary set to disabled/i,
    )
    const receipt = await h.leave()

    assert.match(receipt, /Housekeeping complete/i)
    h.assertSessionReads()
})

test("leave guard permits a transaction containing only a decompress command", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h)
    await h.leave()
    h.addText("next-pass-user", "Restore the parser source messages.", "user")
    await h.enter()
    await h.command("decompress 1")

    const receipt = await h.leave()

    assert.match(receipt, /Housekeeping complete/i)
    assert.match(visibleText(await h.render()), /Investigate the parser boundary\./)
    h.assertSessionReads()
})

test("leave guard permits a transaction containing only a toggle command", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h)
    await h.leave()
    h.addText("next-pass-user", "Toggle the parser summary.", "user")
    await h.enter()
    await h.command("toggle 1 0")

    const receipt = await h.leave()

    assert.match(receipt, /Housekeeping complete/i)
    h.assertSessionReads()
})

test("completed forced leave retry returns the same receipt without an active transaction", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    const identity = {
        callID: "forced-leave-retry",
        messageID: "forced-leave-retry-message",
    }

    const receipt = await h.run("leave_housekeeping", { force: true }, identity)

    assert.equal(h.ctx.state.housekeeping, null)
    assert.match(receipt, /Housekeeping complete/i)
    assert.equal(await h.run("leave_housekeeping", {}, identity), receipt)
    assert.equal(await h.run("leave_housekeeping", { force: false }, identity), receipt)
    h.assertSessionReads()
})

test("force cannot bypass pending summary buffer validation", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h)
    await h.leave()
    h.addText("next-pass-user", "Revise the parser summary.", "user")
    await h.enter()
    await h.run("edit_summary", {
        blockId: 1,
        oldString: "Parser findings.",
        newString: "",
    })

    await assert.rejects(h.leave({ force: true }), /empty|non-empty|blank/i)
    assert.ok(h.ctx.state.housekeeping)
    assert.match(visibleText(await h.render()), /Parser findings\./)

    await h.run("append_summary", { blockId: 1, text: "Repaired parser findings." })
    const receipt = await h.leave({ force: true })

    assert.match(receipt, /Housekeeping complete/i)
    assert.equal(h.ctx.state.housekeeping, null)
    h.assertSessionReads()
})

test("leave tool exposes optional force without advertising an override", async (t) => {
    const h = await createHousekeepingHarness(t)
    const leave = createLeaveHousekeepingTool(h.ctx)
    const schema = tool.schema.object(leave.args)

    assert.deepEqual(schema.parse({}), {})
    assert.deepEqual(schema.parse({ force: true }), { force: true })
    assert.deepEqual(schema.parse({ force: false }), { force: false })
    assert.throws(() => schema.parse({ force: "true" }))
    assert.throws(() => schema.parse({ force: 1 }))
    assert.equal(
        leave.description,
        "Commit the accumulated housekeeping draft and exit the mode. Finish all intended memo updates, compression, expansions, rewrites, version changes, and summary edits first. Preserve essential findings from housekeeping, then call leave_housekeeping once to publish all changes together. Do not leave between individual edits or blocks. Reading back the draft is optional.",
    )
    assert.doesNotMatch(leave.description, /force|override|bypass/i)
    const forceDescription =
        (leave.args as Record<string, { description?: string }>).force?.description ?? ""
    assert.doesNotMatch(forceDescription, /force=true|override|bypass/i)
})

test("entry stores the complete todo response as one topic item for a null memo", async (t) => {
    const h = await createHousekeepingHarness(t)
    const todos = [
        {
            id: "todo-001",
            content: "Review the deployment checklist",
            status: "pending",
            priority: "high",
            metadata: { owner: "alex", labels: ["release", "ops"], estimate: 3 },
        },
        {
            id: "todo-001",
            content: "Review the deployment checklist",
            status: "pending",
            priority: "high",
            metadata: { owner: "alex", labels: ["release", "ops"], estimate: 3 },
        },
        {
            id: "todo-002",
            content: "Update the API documentation",
            status: "in_progress",
            priority: "medium",
            metadata: { owner: "sam", startedAt: "2025-01-15T09:30:00Z" },
        },
        {
            id: "todo-003",
            content: "Add request validation",
            status: "completed",
            priority: "low",
            metadata: { owner: "lee", completedAt: "2025-01-14T16:45:00Z" },
        },
        {
            id: "todo-004",
            content: "Retire the legacy webhook",
            status: "cancelled",
            priority: "medium",
            metadata: { owner: "alex", cancellationReason: "replaced by event stream" },
        },
    ]
    h.todo.mock.mockImplementationOnce(async () => ({ data: todos }))

    await h.enter()

    const todoItem = JSON.stringify(todos)
    assert.equal(await h.readMemo(), `# Todo status\n${todoItem}`)
    assert.deepEqual(h.todo.mock.calls[0].arguments[0], { path: { id: h.sessionID } })
    await h.leave({ force: true })
    assert.equal(await h.readMemo(), `# Todo status\n${todoItem}`)
    await h.restart()
    assert.equal(await h.readMemo(), `# Todo status\n${todoItem}`)
})

test("entry replaces the positioned todo topic and its nested notes only in the draft", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", {
        action: "append",
        topics: [{ topicTitle: "Before", textItems: ["keep before"] }],
    })
    await h.run("edit_memo", {
        action: "append",
        topics: [
            {
                topicTitle: "Todo status",
                textItems: ["old todo"],
                topics: [{ topicTitle: "Old notes", textItems: ["remove this"] }],
            },
        ],
    })
    await h.run("edit_memo", {
        action: "append",
        topics: [{ topicTitle: "After", textItems: ["keep after"] }],
    })
    await h.leave({ force: true })
    h.todo.mock.mockImplementationOnce(async () => ({ data: [{ id: "fresh", status: "pending" }] }))

    h.addText("next-pass-user", "Refresh the task list.", "user")
    await h.enter()

    const expected =
        '# Before\nkeep before\n# Todo status\n[{"id":"fresh","status":"pending"}]\n# After\nkeep after'
    assert.equal(await h.readMemo(), expected)
    const injected = (await h.render())
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text" && part.text.startsWith("[Memo]\n"))
        .map((part) => part.text)
    assert.deepEqual(injected, [
        "[Memo]\n# Before\nkeep before\n# Todo status\nold todo\n## Old notes\nremove this\n# After\nkeep after",
    ])
    await h.leave({ force: true })
    assert.equal(await h.readMemo(), expected)
    await h.restart()
    assert.equal(await h.readMemo(), expected)
})

test("an empty todo response clears the existing topic while retaining its position", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", {
        action: "append",
        topics: [{ topicTitle: "Before", textItems: ["keep"] }],
    })
    await h.run("edit_memo", {
        action: "append",
        topics: [{ topicTitle: "Todo status", textItems: ["old"] }],
    })
    await h.run("edit_memo", {
        action: "append",
        topics: [{ topicTitle: "After", textItems: ["keep"] }],
    })
    await h.leave({ force: true })
    h.todo.mock.mockImplementationOnce(async () => ({ data: [] }))

    h.addText("next-pass-user", "Refresh the empty task list.", "user")
    await h.enter()

    assert.equal(await h.readMemo(), "# Before\nkeep\n# Todo status\n# After\nkeep")
    await h.leave({ force: true })
    await h.restart()
    assert.equal(await h.readMemo(), "# Before\nkeep\n# Todo status\n# After\nkeep")
})

test("public entry with empty todo data retains an empty topic for a null memo", async (t) => {
    const h = await createHousekeepingHarness(t)
    h.todo.mock.mockImplementationOnce(async () => ({ data: [] }))

    await h.run("enter_housekeeping")

    assert.equal(await h.readMemo(), "# Todo status")
    await h.run("leave_housekeeping", { force: true })
    await h.restart()
    assert.equal(await h.readMemo(), "# Todo status")
})

for (const { name, configure } of [
    {
        name: "a rejected todo request",
        configure: (h: Awaited<ReturnType<typeof createHousekeepingHarness>>) =>
            h.todo.mock.mockImplementationOnce(async () => {
                throw new Error("todo request failed")
            }),
    },
    {
        name: "a todo API error response",
        configure: (h: Awaited<ReturnType<typeof createHousekeepingHarness>>) =>
            h.todo.mock.mockImplementationOnce(async () => ({
                error: new Error("todo API failed"),
            })),
    },
    {
        name: "a todo response without data",
        configure: (h: Awaited<ReturnType<typeof createHousekeepingHarness>>) =>
            h.todo.mock.mockImplementationOnce(async () => ({ data: undefined })),
    },
]) {
    test(`failed ${name} leaves the memo untouched and permits entry`, async (t) => {
        const h = await createHousekeepingHarness(t)
        await h.enter()
        await h.run("edit_memo", { action: "append", textItems: ["Existing memo."] })
        await h.leave({ force: true })
        configure(h)

        h.addText("next-pass-user", "Refresh the task list.", "user")
        await h.enter()

        assert.equal(await h.readMemo(), "Existing memo.")
        assert.equal(h.todo.mock.callCount(), 2)
        await h.leave({ force: true })
        await h.restart()
        assert.equal(await h.readMemo(), "Existing memo.")
    })
}

test("read_memo reports empty after removing the last topic and committing", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", {
        action: "append",
        topics: [{ topicTitle: "Temporary", textItems: ["memo"] }],
    })
    await h.run("edit_memo", { action: "remove", path: "Temporary" })
    assert.equal(await h.readMemo(), "(memo is empty)")
    await h.leave({ force: true })
    assert.equal(await h.readMemo(), "(memo is empty)")
    await h.restart()
    assert.equal(await h.readMemo(), "(memo is empty)")
    h.assertSessionReads()
})

for (const { name, legacyMemo, expected } of [
    {
        name: "plain text",
        legacyMemo: "Legacy notes\ncontinued line",
        expected: "Legacy notes\ncontinued line",
    },
    {
        name: "markdown with an empty header",
        legacyMemo: "# Setup\n- step\n## Empty",
        expected: "# Setup\nstep\n## Empty",
    },
    {
        name: "empty text",
        legacyMemo: "",
        expected: "(memo is empty)",
    },
    {
        name: "whitespace-only text",
        legacyMemo: " \n\t ",
        expected: "(memo is empty)",
    },
    { name: "null", legacyMemo: null, expected: "(memo is empty)" },
]) {
    test(`session restart migrates legacy persisted ${name} memo`, async (t) => {
        const h = await createHousekeepingHarness(t)
        const persisted = await readPersistedFixture(h.sessionID)
        persisted.memo = legacyMemo
        await writePersistedFixture(h.sessionID, persisted)

        await h.restart()

        assert.equal(await h.readMemo(), expected)
        h.assertSessionReads()
    })
}

test("session restart reloads referenced open and completed snapshots for revert and restore", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", {
        action: "append",
        topics: [{ topicTitle: "Plan", textItems: ["committed"] }],
    })
    await h.leave({ force: true })

    h.addText("next-pass-user", "Prepare another memo revision.", "user")
    await h.enter()
    await h.run("edit_memo", {
        action: "append",
        topics: [{ topicTitle: "Draft", textItems: ["staged"] }],
    })
    await h.restart()

    const draftView = "# Plan\ncommitted\n# Draft\nstaged"
    assert.equal(await h.readMemo(), draftView)
    const openMemoInjections = (await h.render())
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text" && part.text.startsWith("[Memo]\n"))
        .map((part) => part.text)
    assert.deepEqual(openMemoInjections, ["[Memo]\n# Plan\ncommitted"])
    await assert.rejects(h.enter(), /already|recursive|active/i)
    await h.leave({ force: true })

    const completed = structuredClone(h.history)
    await h.restart()
    assert.equal(await h.readMemo(), draftView)
    const completedMemoInjections = (await h.render())
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text" && part.text.startsWith("[Memo]\n"))
        .map((part) => part.text)
    assert.deepEqual(completedMemoInjections, [`[Memo]\n${draftView}`])

    const latestLeaveCallID = completed
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "tool" && part.tool === "leave_housekeeping")
        .at(-1)?.callID
    assert.ok(latestLeaveCallID)
    h.setHistory(
        completed.map((message) => ({
            ...message,
            parts: message.parts.filter(
                (part) => part.type !== "tool" || part.callID !== latestLeaveCallID,
            ),
        })),
    )
    await h.render()
    assert.equal(await h.readMemo(), draftView)
    await assert.rejects(h.enter(), /already|recursive|active/i)

    h.setHistory(completed)
    await h.render()
    assert.equal(await h.readMemo(), draftView)
    const restoredMemoInjections = (await h.render())
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text" && part.text.startsWith("[Memo]\n"))
        .map((part) => part.text)
    assert.deepEqual(restoredMemoInjections, [`[Memo]\n${draftView}`])
    h.assertSessionReads()
})

test("injected memo preserves nested sections and plain text items", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", {
        action: "append",
        topics: [
            {
                topicTitle: "Plan",
                textItems: ["first", "last"],
                topics: [{ topicTitle: "Nested", textItems: ["child"] }],
            },
        ],
    })
    await h.leave({ force: true })

    const memoInjections = (await h.render())
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text" && part.text.startsWith("[Memo]\n"))
        .map((part) => part.text)
    assert.deepEqual(memoInjections, ["[Memo]\n# Plan\nfirst\nlast\n## Nested\nchild"])
    h.assertSessionReads()
})

test("edit_memo requires entry even for an otherwise valid empty-memo insertion", async (t) => {
    const h = await createHousekeepingHarness(t)
    await assert.rejects(
        h.run("edit_memo", { action: "append", textItems: ["Do not publish."] }),
        /enter_housekeeping/i,
    )
    assert.equal(await h.readMemo(), "(memo is empty)")
})

test("edit_memo public input schema exposes three topic levels without limiting runtime memo depth", async (t) => {
    const h = await createHousekeepingHarness(t)
    const editMemo = createEditMemoTool(h.ctx)
    const schema = tool.schema.object(editMemo.args)
    const nestedTopics = (
        depth: number,
        leafTextItems: string[],
    ): Array<Record<string, unknown>> => {
        let topics: Array<Record<string, unknown>> = [
            { topicTitle: `Level ${depth}`, textItems: leafTextItems },
        ]
        for (let level = depth - 1; level >= 1; level -= 1) {
            topics = [{ topicTitle: `Level ${level}`, topics }]
        }
        return topics
    }
    const threeTopics = {
        action: "append",
        textItems: ["root one", "root two"],
        topics: nestedTopics(3, ["leaf string"]),
    }
    assert.deepEqual(schema.parse(threeTopics), threeTopics)
    assert.deepEqual(schema.parse({ action: "append", textItems: ["root string"] }), {
        action: "append",
        textItems: ["root string"],
    })
    assert.deepEqual(
        schema.parse({
            action: "append",
            topics: [{ topicTitle: "Shallow", textItems: ["topic string"] }],
        }),
        {
            action: "append",
            topics: [{ topicTitle: "Shallow", textItems: ["topic string"] }],
        },
    )
    assert.throws(() => schema.parse({ action: "append", topics: nestedTopics(4, ["too deep"]) }))
    await h.enter()
    await h.run("edit_memo", { action: "append", topics: nestedTopics(6, ["runtime leaf"]) })
    assert.match(await h.readMemo(), /###### Level 6\nruntime leaf/)
    const wrongShapes: unknown[] = [
        { action: "append", textItems: "not an array" },
        { action: "append", textItems: [1] },
        { action: "append", textItems: ["ok"], topics: "not an array" },
        { action: "append", topics: [{ topicTitle: "Plan", textItems: "not an array" }] },
        { action: "append", topics: ['{"topicTitle":"Plan"}'] },
        { action: "append", topics: [{ textItems: ["missing title"] }] },
        { action: "append", topics: [{ topicTitle: 7 }] },
        {
            action: "append",
            topics: [{ topicTitle: "Plan", topics: ['{"topicTitle":"Nested"}'] }],
        },
    ]
    for (const wrong of wrongShapes) assert.throws(() => schema.parse(wrong))
})

for (const { name, edit, expected } of [
    {
        name: "text items",
        edit: { action: "append", textItems: ["beta"] },
        expected: "alpha\nbeta",
    },
    {
        name: "topics",
        edit: { action: "append", topics: [{ topicTitle: "Plan", textItems: ["beta"] }] },
        expected: "alpha\n# Plan\nbeta",
    },
]) {
    test(`memo append accumulates ${name}`, async (t) => {
        const h = await createHousekeepingHarness(t)
        await h.enter()
        await h.run("edit_memo", { action: "append", textItems: ["alpha"] })
        await h.run("edit_memo", edit)
        assert.equal(await h.readMemo(), expected)
        await h.leave({ force: true })
        assert.equal(await h.readMemo(), expected)
        await h.restart()
        assert.equal(await h.readMemo(), expected)
        h.assertSessionReads()
    })
}

for (const { name, args, error } of [
    {
        name: "a missing topic path",
        args: { action: "remove", path: "Missing" },
        error: /not found/i,
    },
    {
        name: "a string removal without its delimiter",
        args: { action: "remove", path: "Draft" },
        error: /not found|delimiter/i,
    },
]) {
    test(`edit_memo rejects ${name} without losing earlier accumulated edits`, async (t) => {
        const h = await createHousekeepingHarness(t)
        await h.enter()
        await h.run("edit_memo", { action: "append", textItems: ["Draft memo."] })
        await assert.rejects(h.run("edit_memo", args), error)
        assert.equal(await h.readMemo(), "Draft memo.")
        await h.run("edit_memo", { action: "append", textItems: ["Repaired memo."] })
        await h.leave({ force: true })
        assert.equal(await h.readMemo(), "Draft memo.\nRepaired memo.")
        h.assertSessionReads()
    })
}

test("draft memo inspection does not publish the memo to ordinary model context", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h)
    await h.run("edit_memo", { action: "append", textItems: ["Committed parser memo."] })
    await h.leave()
    h.addText("next-pass-user", "Prepare a draft memo update.", "user")
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Staged parser memo."] })
    assert.equal(await h.readMemo(), "Committed parser memo.\nStaged parser memo.")
    const ordinaryText = (await h.render())
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n")
    assert.match(ordinaryText, /Committed parser memo\./)
    assert.doesNotMatch(ordinaryText, /Staged parser memo\./)

    await h.leave({ force: true })
    await h.restart()
    assert.equal(await h.readMemo(), "Committed parser memo.\nStaged parser memo.")
    h.assertSessionReads()
})

test("restart restores an open transaction's draft and tool restrictions until leave", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h, "Recovered parser summary.")
    await h.run("edit_memo", {
        action: "append",
        topics: [{ topicTitle: "Recovered", textItems: ["draft memo"] }],
    })
    await h.restart()

    assert.equal(await h.readMemo(), "# Recovered\ndraft memo")
    assert.match(await h.versions(1, 1), /Recovered parser summary\./)
    await assert.rejects(h.guard("bash"), /housekeeping/i)
    await assert.rejects(h.enter(), /already|recursive|active/i)
    assert.match(visibleText(await h.render()), /Investigate the parser boundary\./)
    await h.leave()
    await h.restart()
    assert.equal(await h.readMemo(), "# Recovered\ndraft memo")
    assert.doesNotMatch(visibleText(await h.render()), /Investigate the parser boundary\./)
    await h.guard("bash")
    h.assertSessionReads()
})

test("leave applies compression and memo together and reopening after revert undoes both", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h, "Transaction summary.")
    await h.run("edit_memo", {
        action: "append",
        topics: [{ topicTitle: "Transaction", textItems: ["memo"] }],
    })
    const beforeLeave = structuredClone(h.history)
    await h.leave()
    const committed = structuredClone(h.history)
    assert.doesNotMatch(visibleText(await h.render()), /Investigate the parser boundary\./)
    assert.equal(await h.readMemo(), "# Transaction\nmemo")

    h.setHistory(beforeLeave)
    await h.render()
    await h.restart()
    assert.equal(await h.readMemo(), "# Transaction\nmemo")
    assert.match(visibleText(await h.render()), /Investigate the parser boundary\./)
    await assert.rejects(h.guard("read"), /housekeeping/i)

    h.setHistory(committed)
    await h.render()
    assert.doesNotMatch(visibleText(await h.render()), /Investigate the parser boundary\./)
    assert.equal(await h.readMemo(), "# Transaction\nmemo")
    await h.guard("read")

    const committedSavings = h.ctx.state.stats.totalPruneTokens
    h.setHistory(beforeLeave)
    await h.render()
    await h.leave()
    assert.equal(h.ctx.state.stats.totalPruneTokens, committedSavings)
    await h.render()
    assert.equal(h.ctx.state.stats.totalPruneTokens, committedSavings)
    await h.restart()
    assert.equal(h.ctx.state.stats.totalPruneTokens, committedSavings)
    assert.equal(await h.readMemo(), "# Transaction\nmemo")
    h.assertSessionReads()
})

test("failed entry host read leaves the session outside mode and allows retry", async (t) => {
    const h = await createHousekeepingHarness(t)
    const calls = h.client.session.messages.mock.callCount()
    h.client.session.messages.mock.mockImplementationOnce(async () => {
        throw new Error("entry transcript unavailable")
    })

    await assert.rejects(h.enter(), /entry transcript unavailable/)

    assert.equal(h.client.session.messages.mock.callCount(), calls + 1)
    await h.guard("read")
    await h.enter()
    await h.leave({ force: true })
    h.assertSessionReads()
})

test("concurrent entry attempts enable one transaction and reject the other without losing its draft", async (t) => {
    const h = await createHousekeepingHarness(t)
    const results = await Promise.allSettled([h.enter(), h.enter()])
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1)
    const rejected = results.find((result) => result.status === "rejected")
    assert.ok(rejected && rejected.status === "rejected")
    assert.match(String(rejected.reason), /already|recursive|active/i)
    await h.run("edit_memo", { action: "append", textItems: ["Single transaction."] })
    await h.leave({ force: true })
    assert.equal(await h.readMemo(), "Single transaction.")
    h.assertSessionReads()
})

test("leave rejects an invalid summary without publishing an otherwise valid memo edit", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h, "Committed parser summary.")
    await h.run("edit_memo", { action: "append", textItems: ["Committed parser memo."] })
    await h.leave()
    h.addText("next-pass-user", "Revise the parser summary and memo.", "user")
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Staged parser memo."] })
    await h.run("edit_summary", {
        blockId: 1,
        oldString: "Committed parser summary.",
        newString: "",
    })
    await assert.rejects(h.leave({ force: true }), /empty|non-empty|blank/i)
    await h.restart()
    assert.equal(await h.readMemo(), "Committed parser memo.\nStaged parser memo.")
    const ordinaryText = (await h.render())
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text")
        .map((part) => part.text)
        .join("\n")
    assert.match(ordinaryText, /Committed parser memo\./)
    assert.match(ordinaryText, /Committed parser summary\./)
    assert.doesNotMatch(ordinaryText, /Staged parser memo\./)
    await h.run("append_summary", { blockId: 1, text: "Repaired parser summary." })
    await h.leave({ force: true })
    await h.restart()
    assert.equal(await h.readMemo(), "Committed parser memo.\nStaged parser memo.")
    assert.match(await h.versions(1, 2), /Repaired parser summary\./)
    h.assertSessionReads()
})

test("leave persistence failure keeps all effects staged and permits a durable retry", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await stageBlock(h, "Durable parser summary.")
    await h.run("edit_memo", { action: "append", textItems: ["Durable parser memo."] })
    const file = getSessionFilePath(h.sessionID)
    const backup = `${file}.test-backup`
    await rename(file, backup)
    await mkdir(file)
    try {
        await assert.rejects(h.leave(), /persist|write|directory|EISDIR|EEXIST|rename/i)
        assert.equal(await h.readMemo(), "Durable parser memo.")
        assert.match(visibleText(await h.render()), /Investigate the parser boundary\./)
        await assert.rejects(h.guard("read"), /housekeeping/i)
    } finally {
        await rm(file, { recursive: true, force: true })
        await rename(backup, file)
    }
    await h.leave()
    await h.restart()
    assert.equal(await h.readMemo(), "Durable parser memo.")
    assert.doesNotMatch(visibleText(await h.render()), /Investigate the parser boundary\./)
    await h.guard("read")
    h.assertSessionReads()
})

test("failed memo persistence leaves the previous draft intact and supports retry", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    const file = getSessionFilePath(h.sessionID)
    const backup = `${file}.mutation-backup`
    await rename(file, backup)
    await mkdir(file)
    try {
        await assert.rejects(
            h.run(
                "edit_memo",
                { action: "append", textItems: ["Uncommitted draft."] },
                { callID: "memo-retry" },
            ),
            /persist|write|directory|EISDIR|EEXIST|rename/i,
        )
        assert.equal(await h.readMemo(), "(memo is empty)")
    } finally {
        await rm(file, { recursive: true, force: true })
        await rename(backup, file)
    }
    const firstResult = await h.run(
        "edit_memo",
        { action: "append", textItems: ["Durable draft."] },
        { callID: "memo-retry" },
    )
    const retryResult = await h.run(
        "edit_memo",
        { action: "append", textItems: ["Durable draft."] },
        { callID: "memo-retry" },
    )
    assert.ok(firstResult.length > 0)
    assert.equal(retryResult, firstResult)
    assert.equal(await h.readMemo(), "Durable draft.")
    await h.leave({ force: true })
})

test("edit_memo appends into a selected topic, inserts after a sibling, removes by prefix, and clears in place", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", {
        action: "append",
        topics: [{ topicTitle: "Plan", textItems: ["first"] }],
    })
    await h.run("edit_memo", {
        action: "append",
        parent: "Plan",
        topics: [{ topicTitle: "Details" }],
    })
    await h.run("edit_memo", {
        action: "append",
        parent: "Plan/Details",
        textItems: ["temporary"],
    })
    const relocated = await h.run("edit_memo", {
        action: "append",
        parent: "Plan",
        after: "Plan/Details",
        textItems: ["relocated string"],
    })
    assert.match(relocated, /relocat|string portion/i)
    await h.run("edit_memo", {
        action: "append",
        parent: "Plan",
        after: "Plan/Details",
        topics: [{ topicTitle: "Follow-up", textItems: ["later"] }],
    })
    await h.run("edit_memo", {
        action: "remove",
        path: "Plan//fir",
    })

    assert.equal(
        await h.readMemo(),
        "# Plan\nrelocated string\n## Details\ntemporary\n## Follow-up\nlater",
    )

    await h.run("edit_memo", { action: "clear", path: "Plan/Details" })
    assert.equal(await h.readMemo(), "# Plan\nrelocated string\n## Details\n## Follow-up\nlater")
    await h.run("edit_memo", { action: "clear", path: "Plan/Follow-up" })
    assert.equal(await h.readMemo(), "# Plan\nrelocated string\n## Details\n## Follow-up")
    await h.leave({ force: true })
    assert.equal(await h.readMemo(), "# Plan\nrelocated string\n## Details\n## Follow-up")
})

test("edit_memo renders separated text items before topics without normalization warnings", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    const result = await h.run("edit_memo", {
        action: "append",
        topics: [
            {
                topicTitle: "Outer",
                textItems: ["first", "second"],
                topics: [{ topicTitle: "Inner", textItems: ["child"] }],
            },
        ],
    })

    assert.doesNotMatch(result, /normaliz|order/i)
    assert.equal(await h.readMemo(), "# Outer\nfirst\nsecond\n## Inner\nchild")
    await h.leave({ force: true })
})

test("invalid memo actions reject without corrupting the draft", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Keep me."] })
    await h.run("edit_memo", { action: "append", textItems: ["Keep more."] })
    await h.run("edit_memo", {
        action: "append",
        topics: [{ topicTitle: "Plan", topics: [{ topicTitle: "Existing" }] }],
    })
    let tooDeep: unknown = { topicTitle: "Level 7" }
    for (let level = 6; level >= 1; level--) {
        tooDeep = { topicTitle: `Level ${level}`, topics: [tooDeep] }
    }

    for (const args of [
        {},
        { oldString: "", newString: "Unsupported legacy call." },
        { action: "clear" },
        { action: "remove", path: "Missing" },
        { action: "clear", path: "Missing" },
        { action: "remove", path: "//Keep" },
        { action: "append", textItems: ["Keep me."] },
        { action: "append", topics: [{ topicTitle: "Bad/Topic" }] },
        { action: "append", topics: [{ topicTitle: "Plan" }] },
        { action: "append", textItems: ["misordered"], parent: "Absent" },
        {
            action: "append",
            parent: "Plan",
            after: "Plan/Absent",
            topics: [{ topicTitle: "Missing sibling" }],
        },
        {
            action: "append",
            parent: "Plan",
            after: "Plan",
            topics: [{ topicTitle: "Wrong parent" }],
        },
        { action: "append", topics: [tooDeep] },
    ]) {
        await assert.rejects(h.run("edit_memo", args))
        assert.equal(await h.readMemo(), "Keep me.\nKeep more.\n# Plan\n## Existing")
    }

    await h.leave({ force: true })
})

test("edit_memo appends multiple text items and topics at the root and beneath a parent", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", {
        action: "append",
        textItems: ["First", "Second"],
        topics: [{ topicTitle: "Verification", textItems: ["Run tests"], topics: [] }],
    })
    assert.equal(await h.readMemo(), "First\nSecond\n# Verification\nRun tests")
    await h.run("edit_memo", {
        action: "append",
        topics: [
            {
                topicTitle: "Plan",
                textItems: ["base"],
                topics: [{ topicTitle: "Existing" }],
            },
        ],
    })
    await h.run("edit_memo", {
        action: "append",
        parent: "Plan",
        textItems: ["Added one", "Added two"],
        topics: [
            { topicTitle: "Details", textItems: ["detail"] },
            { topicTitle: "Follow-up", textItems: ["later"] },
        ],
    })
    assert.equal(
        await h.readMemo(),
        "First\nSecond\n# Verification\nRun tests\n# Plan\nbase\nAdded one\nAdded two\n## Existing\n## Details\ndetail\n## Follow-up\nlater",
    )
    await h.leave({ force: true })
})

test("edit_memo splits multiline text items at root and within nested topics", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", {
        action: "append",
        textItems: ["root one\nroot two\r\nroot three\rroot four"],
        topics: [
            {
                topicTitle: "Plan",
                textItems: ["nested one\nnested two\r\nnested three\rnested four"],
            },
        ],
    })

    assert.deepEqual(await memoWithStagedChanges(h), [
        "root one",
        "root two",
        "root three",
        "root four",
        {
            topic: "Plan",
            items: ["nested one", "nested two", "nested three", "nested four"],
        },
    ])
    assert.equal(
        await h.readMemo(),
        "root one\nroot two\nroot three\nroot four\n# Plan\nnested one\nnested two\nnested three\nnested four",
    )
    await h.leave({ force: true })
})

test("edit_memo removes split lines independently by prefix at the root and in a nested topic", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", {
        action: "append",
        textItems: ["alpha\nbeta"],
        topics: [{ topicTitle: "Plan", textItems: ["nested alpha\nnested beta"] }],
    })
    await h.run("edit_memo", { action: "remove", path: "//beta" })
    await h.run("edit_memo", { action: "remove", path: "Plan//nested beta" })

    assert.deepEqual(await memoWithStagedChanges(h), [
        "alpha",
        { topic: "Plan", items: ["nested alpha"] },
    ])
    assert.equal(await h.readMemo(), "alpha\n# Plan\nnested alpha")
    await h.leave({ force: true })
})

test("edit_memo rejects a duplicate introduced by splitting without changing the earlier draft", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Draft memo."] })
    const staged = await memoWithStagedChanges(h)

    await assert.rejects(
        h.run("edit_memo", { action: "append", textItems: ["Fresh line\nDraft memo."] }),
        /duplicate/i,
    )

    assert.deepEqual(await memoWithStagedChanges(h), staged)
    assert.equal(await h.readMemo(), "Draft memo.")
    await h.leave({ force: true })
})

test("edit_memo inserts multiple topics after an anchor in submitted order before following siblings", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", {
        action: "append",
        topics: [
            {
                topicTitle: "Plan",
                topics: [
                    { topicTitle: "Alpha", textItems: ["a"] },
                    { topicTitle: "Beta", textItems: ["b"] },
                    { topicTitle: "Gamma", textItems: ["c"] },
                ],
            },
        ],
    })
    await h.run("edit_memo", {
        action: "append",
        parent: "Plan",
        after: "Plan/Alpha",
        topics: [
            { topicTitle: "Inserted one", textItems: ["one"] },
            { topicTitle: "Inserted two", textItems: ["two"] },
        ],
    })
    assert.equal(
        await h.readMemo(),
        "# Plan\n## Alpha\na\n## Inserted one\none\n## Inserted two\ntwo\n## Beta\nb\n## Gamma\nc",
    )
    await h.leave({ force: true })
})

test("edit_memo rejects a late duplicate or over-deep batch without changing the earlier draft", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Draft memo."] })
    for (const args of [
        { action: "append", textItems: ["fresh", "Draft memo."] },
        { action: "append", topics: [{ topicTitle: "Fresh" }, { topicTitle: "Fresh" }] },
    ]) {
        await assert.rejects(h.run("edit_memo", args))
        assert.equal(await h.readMemo(), "Draft memo.")
    }
    await h.run("edit_memo", {
        action: "append",
        topics: [
            {
                topicTitle: "L1",
                topics: [
                    {
                        topicTitle: "L2",
                        topics: [
                            {
                                topicTitle: "L3",
                                topics: [
                                    {
                                        topicTitle: "L4",
                                        topics: [
                                            {
                                                topicTitle: "L5",
                                                topics: [{ topicTitle: "L6" }],
                                            },
                                        ],
                                    },
                                ],
                            },
                        ],
                    },
                ],
            },
        ],
    })
    const deepDraft = "Draft memo.\n# L1\n## L2\n### L3\n#### L4\n##### L5\n###### L6"
    assert.equal(await h.readMemo(), deepDraft)
    await assert.rejects(
        h.run("edit_memo", {
            action: "append",
            parent: "L1/L2/L3/L4/L5/L6",
            topics: [{ topicTitle: "L7" }],
        }),
    )
    assert.equal(await h.readMemo(), deepDraft)
    await h.leave({ force: true })
})

test("edit_memo rejects malformed append fields including serialized nested topics", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Draft memo."] })
    for (const args of [
        { action: "append", textItems: "not an array" },
        { action: "append", textItems: [1] },
        { action: "append", textItems: ["ok"], topics: "not an array" },
        { action: "append", topics: [{ topicTitle: "Plan", textItems: "not an array" }] },
        { action: "append", topics: ['{"topicTitle":"Plan"}'] },
        {
            action: "append",
            topics: [{ topicTitle: "Plan", topics: ['{"topicTitle":"Nested"}'] }],
        },
        { action: "append", topics: [{ textItems: ["missing title"] }] },
        { action: "append", topics: [{ topicTitle: 7 }] },
        { action: "append", parent: 7, textItems: ["text"] },
        { action: "append", after: 7, textItems: ["text"] },
    ]) {
        await assert.rejects(h.run("edit_memo", args))
        assert.equal(await h.readMemo(), "Draft memo.")
    }
    await h.leave({ force: true })
})

test("edit_memo rejects an append without any text item or topic", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Draft memo."] })
    for (const args of [
        { action: "append" },
        { action: "append", textItems: [] },
        { action: "append", topics: [] },
        { action: "append", textItems: [], topics: [] },
    ]) {
        await assert.rejects(h.run("edit_memo", args))
        assert.equal(await h.readMemo(), "Draft memo.")
    }
    await h.leave({ force: true })
})

test("edit_memo rejects legacy content arguments even alongside valid text items", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Draft memo."] })
    for (const args of [
        { action: "append", content: "Legacy content." },
        { action: "append", textItems: ["valid text"], content: "Legacy content." },
        {
            action: "append",
            textItems: ["valid text"],
            content: { topic: "Legacy", items: ["nested"] },
        },
        { action: "append", topics: [{ topicTitle: "Valid" }], content: "Legacy content." },
    ]) {
        await assert.rejects(h.run("edit_memo", args))
        assert.equal(await h.readMemo(), "Draft memo.")
    }
    await h.leave({ force: true })
})

test("edit_memo keeps JSON-looking and bullet-prefixed text items verbatim", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    const serialized = '{"topicTitle":"Not a topic"}'
    await h.run("edit_memo", {
        action: "append",
        textItems: [serialized, "- already bulleted"],
    })
    assert.equal(await h.readMemo(), `${serialized}\n- already bulleted`)
    await h.leave({ force: true })
})

test("leave and a concurrent mutation serialize without losing or leaking the mutation", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    const results = await Promise.allSettled([
        h.leave({ force: true }),
        h.run(
            "edit_memo",
            { action: "append", textItems: ["Serialized draft."] },
            { callID: "concurrent-memo" },
        ),
    ])
    assert.equal(results[0].status, "fulfilled")
    const memoResult = results[1]
    let expectedMemo: string
    if (memoResult.status === "fulfilled") {
        expectedMemo = "Serialized draft."
    } else {
        assert.match(String(memoResult.reason), /enter_housekeeping|active|not.*housekeeping/i)
        expectedMemo = "(memo is empty)"
    }
    await h.restart()
    assert.equal(await h.readMemo(), expectedMemo)
    await h.guard("read")
})

for (const name of [
    "read",
    "write",
    "edit",
    "apply_patch",
    "bash",
    "shell",
    "glob",
    "grep",
    "webfetch",
    "task",
    "unknown_tool",
]) {
    test(`tool execution guard blocks ${name} by default only while housekeeping is active`, async (t) => {
        const h = await createHousekeepingHarness(t)
        const execute = t.mock.fn(async (_args: unknown) => "executed")
        const args = { path: "example.ts" }
        await h.guard(name, args)
        assert.equal(await execute(args), "executed")
        await h.enter()
        await assert.rejects(async () => {
            await h.guard(name, args)
            await execute(args)
        }, /housekeeping/i)
        assert.equal(execute.mock.callCount(), 1)
        await h.leave({ force: true })
        await h.guard(name, args)
        await execute(args)
        assert.equal(execute.mock.callCount(), 2)
        for (const call of execute.mock.calls) assert.deepEqual(call.arguments, [args])
        h.assertSessionReads()
    })
}

for (const name of [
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
]) {
    test(`tool execution guard permits housekeeping API ${name} during mode`, async (t) => {
        const h = await createHousekeepingHarness(t)
        await h.enter()
        await h.guard(name)
        await h.leave({ force: true })
        h.assertSessionReads()
    })
}

for (const name of ["read", "write", "bash", "custom_inspect"]) {
    test(`exact configured exception permits ${name} while unrelated tools remain blocked`, async (t) => {
        const h = await createHousekeepingHarness(t, { allowedTools: [name] })
        await h.enter()
        await h.guard(name)
        await assert.rejects(h.guard(`${name}_other`), /housekeeping/i)
        await assert.rejects(h.guard("unknown_tool"), /housekeeping/i)
        await h.leave({ force: true })
        h.assertSessionReads()
    })
}

test("an allowed exception still fails when its host executor denies permission", async (t) => {
    const h = await createHousekeepingHarness(t, { allowedTools: ["bash"] })
    const execute = t.mock.fn(async (_args: unknown) => {
        throw new Error("host permission denied")
    })
    const args = { command: "pwd" }
    await h.enter()
    await assert.rejects(async () => {
        await h.guard("bash", args)
        await execute(args)
    }, /host permission denied/)
    assert.equal(execute.mock.callCount(), 1)
    assert.deepEqual(execute.mock.calls[0].arguments, [args])
    await h.leave({ force: true })
    h.assertSessionReads()
})

test("parallel dispatch validates nested tools and cannot bypass the default block", async (t) => {
    const h = await createHousekeepingHarness(t, { allowedTools: ["multi_tool_use.parallel"] })
    await h.enter()
    await h.guard("multi_tool_use.parallel", {
        tool_uses: [{ recipient_name: "functions.read_memo", parameters: {} }],
    })
    await assert.rejects(
        h.guard("multi_tool_use.parallel", {
            tool_uses: [
                { recipient_name: "functions.read", parameters: { filePath: "example.ts" } },
            ],
        }),
        /read|housekeeping/i,
    )
    await assert.rejects(
        h.guard("multi_tool_use.parallel", {
            tool_uses: [{ recipient_name: "functions.unknown_tool", parameters: {} }],
        }),
        /housekeeping/i,
    )
    await h.leave({ force: true })
    h.assertSessionReads()
})

test("tool-name suffixes do not grant unrelated namespaced tools access", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await assert.rejects(h.guard("vendor.compress"), /housekeeping/i)
    await assert.rejects(h.guard("multi_tool_use.parallel", null), /housekeeping/i)
    await h.leave({ force: true })
})

test("parallel entry and read dispatch never executes read while housekeeping is active", async (t) => {
    const h = await createHousekeepingHarness(t, { allowedTools: ["multi_tool_use.parallel"] })
    const batch = {
        tool_uses: [
            { recipient_name: "functions.enter_housekeeping", parameters: {} },
            { recipient_name: "functions.read", parameters: { filePath: "source.ts" } },
        ],
    }
    const readExecutor = t.mock.fn(async (_args: unknown) => "read executed")
    let entered = false
    const hostExecutor = t.mock.fn(async (input: typeof batch) => {
        for (const child of input.tool_uses) {
            await h.guard(child.recipient_name, child.parameters)
            if (child.recipient_name.endsWith("enter_housekeeping")) {
                await h.enter()
                entered = true
            } else {
                await readExecutor(child.parameters)
            }
        }
    })
    let dispatchError: unknown
    try {
        await h.guard("multi_tool_use.parallel", batch)
        await hostExecutor(batch)
    } catch (error) {
        dispatchError = error
    } finally {
        if (entered) await h.leave({ force: true })
    }

    assert.ok(dispatchError instanceof Error)
    assert.equal(readExecutor.mock.callCount(), 0)
    if (hostExecutor.mock.callCount() === 0) {
        assert.match(dispatchError.message, /parallel|separately/i)
    } else {
        assert.equal(hostExecutor.mock.callCount(), 1)
        assert.equal(entered, true)
        assert.match(dispatchError.message, /housekeeping|blocked/i)
    }
    h.assertSessionReads()
})

test("housekeeping exceptions are recognized by the public configuration validators", () => {
    for (const allowedTools of [[], ["read"], ["bash", "custom_inspect"]]) {
        const input = { housekeeping: { allowedTools } }
        assert.deepEqual(getInvalidConfigKeys(input), [])
        assert.deepEqual(validateConfigTypes(input), [])
    }
})

test("public configuration defaults and explicit compression tool protections", async (t) => {
    const h = await createHousekeepingHarness(t)
    const ctx = { ...h.ctx, directory: h.root } as any
    const defaults = getConfig(ctx)

    assert.equal(defaults.compress.protectSubagent, "metadata")
    assert.deepEqual(Object.keys(defaults.compress.protectedTools), [])
    assert.deepEqual(Object.keys(defaults.commands.protectedTools), [
        "task",
        "todowrite",
        "todoread",
        "compress",
        "batch",
        "plan_enter",
        "plan_exit",
        "write",
        "edit",
    ])

    await mkdir(`${h.root}/.opencode`, { recursive: true })
    const configPath = `${h.root}/.opencode/dcp.jsonc`
    await writeFile(
        configPath,
        JSON.stringify({
            compress: {
                protectedTools: {
                    skill: { protect: true },
                    todoread: { keepLast: 2 },
                    todowrite: { truncateSize: 100 },
                },
            },
        }),
        "utf-8",
    )

    const configured = getConfig(ctx)
    assert.deepEqual(configured.compress.protectedTools.skill, { protect: true })
    assert.deepEqual(configured.compress.protectedTools.todoread, { keepLast: 2 })
    assert.deepEqual(configured.compress.protectedTools.todowrite, { truncateSize: 100 })
    assert.equal(resolveProtectedTool(configured.compress.protectedTools, "skill")?.protect, true)
    assert.equal(
        resolveProtectedTool(configured.compress.protectedTools, "todoread")?.protect,
        true,
    )
    assert.equal(
        resolveProtectedTool(configured.compress.protectedTools, "todowrite")?.protect,
        true,
    )
})

test("public configuration loads each subagent protection mode", async (t) => {
    const h = await createHousekeepingHarness(t)
    const ctx = { ...h.ctx, directory: h.root } as any
    await mkdir(`${h.root}/.opencode`, { recursive: true })
    const configPath = `${h.root}/.opencode/dcp.jsonc`

    for (const mode of ["none", "metadata", "full"]) {
        await writeFile(
            configPath,
            JSON.stringify({ compress: { protectSubagent: mode } }),
            "utf-8",
        )
        const configured = getConfig(ctx)
        assert.equal(configured.compress.protectSubagent, mode)
    }
})

test("public configuration rejects an invalid subagent protection mode", () => {
    const input = { compress: { protectSubagent: "invalid" } }
    assert.deepEqual(getInvalidConfigKeys(input), [])

    const errors = validateConfigTypes(input)
    const error = errors.find((entry) => entry.key === "compress.protectSubagent")
    assert.ok(error)
    assert.match(error.expected, /none/)
    assert.match(error.expected, /metadata/)
    assert.match(error.expected, /full/)
})

test("published configuration schema declares the subagent protection modes and metadata default", async () => {
    const schema = JSON.parse(
        await readFile(new URL("../dcp.schema.json", import.meta.url), "utf-8"),
    ) as any
    const protectSubagent = schema.properties.compress.properties.protectSubagent

    assert.deepEqual(protectSubagent.enum, ["none", "metadata", "full"])
    assert.equal(protectSubagent.default, "metadata")
})

for (const allowedTools of ["read", null, [1], ["read", false]]) {
    test(`configuration rejects invalid allowedTools ${JSON.stringify(allowedTools)}`, () => {
        const errors = validateConfigTypes({ housekeeping: { allowedTools } })
        assert.ok(errors.some((error) => error.key.startsWith("housekeeping.allowedTools")))
    })
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined
}

function housekeepingSnapshotDirectory(sessionID: string): string {
    return join(STORAGE_DIR, "housekeeping", encodeURIComponent(sessionID))
}

function liveCheckpointSummary(state: ReturnType<typeof createSessionState>) {
    return {
        revision: state.revision,
        contentRevision: state.contentRevision,
        prune: structuredClone(state.prune),
        stats: structuredClone(state.stats),
        nudges: structuredClone(state.nudges),
        memo: structuredClone(state.memo),
        housekeeping: structuredClone(state.housekeeping),
        housekeepingHistory: structuredClone(state.housekeepingHistory),
    }
}

function instrumentReadPaths(): { paths: string[]; restore: () => void } {
    const paths: string[] = []
    const originalReadFile = fsPromises.readFile
    fsPromises.readFile = (async (path: any, ...args: any[]) => {
        paths.push(String(path))
        return originalReadFile(path, ...args)
    }) as typeof fsPromises.readFile
    syncBuiltinESMExports()
    return {
        paths,
        restore() {
            fsPromises.readFile = originalReadFile
            syncBuiltinESMExports()
        },
    }
}

function instrumentWritePaths(): { paths: string[]; restore: () => void } {
    const paths: string[] = []
    const originalWriteFile = fsPromises.writeFile
    const originalRename = fsPromises.rename
    fsPromises.writeFile = (async (path: any, ...args: any[]) => {
        paths.push(String(path))
        return originalWriteFile(path, ...args)
    }) as typeof fsPromises.writeFile
    fsPromises.rename = (async (from: any, to: any, ...args: any[]) => {
        paths.push(String(from), String(to))
        return originalRename(from, to, ...args)
    }) as typeof fsPromises.rename
    syncBuiltinESMExports()
    return {
        paths,
        restore() {
            fsPromises.writeFile = originalWriteFile
            fsPromises.rename = originalRename
            syncBuiltinESMExports()
        },
    }
}

test("intact completed restart and render do not load housekeeping details", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Cold historical memo."] })
    await h.leave({ force: true })
    h.addText("after-checkpoint", "Ordinary work after housekeeping.", "user")

    const reads = instrumentReadPaths()
    try {
        await h.restart()
        await h.render()
    } finally {
        reads.restore()
    }
    const directory = housekeepingSnapshotDirectory(h.sessionID)
    assert.deepEqual(
        reads.paths.filter((path) => path.startsWith(directory)),
        [],
        "intact restart and render must not read historical checkpoint payloads",
    )
    assert.equal(await h.readMemo(), "Cold historical memo.")
})

test("ordinary strict save preserves housekeeping detail references without rewriting them", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Strict save memo."] })
    await h.leave({ force: true })

    const before = await readPersistedFixture(h.sessionID)
    const beforeEpisode = recordOf(before.housekeepingHistory?.[0])
    assert.ok(beforeEpisode)

    const writes = instrumentWritePaths()
    try {
        await saveSessionStateStrict(h.ctx.state, h.ctx.logger)
    } finally {
        writes.restore()
    }
    const directory = housekeepingSnapshotDirectory(h.sessionID)
    assert.deepEqual(
        writes.paths.filter((path) => path.startsWith(directory)),
        [],
        "ordinary strict save must not write checkpoint payloads",
    )

    const after = await readPersistedFixture(h.sessionID)
    assert.ok(
        (after.revision ?? 0) > (before.revision ?? 0),
        "strict save must persist the manifest",
    )
    const afterEpisode = recordOf(after.housekeepingHistory?.[0])
    assert.ok(afterEpisode)
    for (const key of ["reference", "entryCheckpoint", "operations"] as const)
        assert.deepEqual(afterEpisode[key], beforeEpisode[key])
    assert.deepEqual(
        recordOf(afterEpisode.completed)?.application,
        recordOf(beforeEpisode.completed)?.application,
    )
})

for (const failure of ["missing", "corrupt"] as const) {
    test(`external checkpoint ${failure} recovery payload fails atomically and permits a usable revert point`, async (t) => {
        const h = await createHousekeepingHarness(t)
        const original = structuredClone(h.history)

        await h.enter()
        await h.run("edit_memo", { action: "append", textItems: ["Memo A."] })
        await h.leave({ force: true })
        const afterA = structuredClone(h.history)
        const episodeAId = h.ctx.state.housekeepingHistory.at(-1)!.id

        h.addText("next-pass-user", "Prepare memo B.", "user")
        await h.enter()
        await h.run("edit_memo", { action: "append", textItems: ["Memo B."] })
        await h.leave({ force: true })
        const episodeBId = h.ctx.state.housekeepingHistory.at(-1)!.id
        const manifest = await readPersistedFixture(h.sessionID)
        assert.equal(manifest.housekeepingHistory?.length, 2)

        const failureError = new Error(`simulated ${failure} application`)
        const repository = createHousekeepingRepository()
        const realReadApplication = repository.readApplication.bind(repository)
        const realReadEpisodeIds: string[] = []
        const readApplication = t.mock.method(
            repository,
            "readApplication",
            async (...args: Parameters<typeof repository.readApplication>) => {
                if (args[1].episodeId === episodeAId) throw failureError
                realReadEpisodeIds.push(args[1].episodeId)
                return realReadApplication(...args)
            },
        )
        t.after(() => readApplication.mock.restore())
        h.ctx.housekeepingRepository = repository

        h.setHistory(original)
        const manifestBefore = await readFile(getSessionFilePath(h.sessionID), "utf-8")
        const liveBefore = liveCheckpointSummary(h.ctx.state)
        await assert.rejects(h.readMemo(), (error) => error === failureError)
        assert.equal(await readFile(getSessionFilePath(h.sessionID), "utf-8"), manifestBefore)
        assert.deepEqual(liveCheckpointSummary(h.ctx.state), liveBefore)
        assert.ok(
            readApplication.mock.calls.some((call) => call.arguments[1].episodeId === episodeAId),
        )
        assert.ok(realReadEpisodeIds.includes(episodeBId))

        h.setHistory(afterA)
        assert.equal(await h.readMemo(), "Memo A.")
    })
}

test("unavailable first-operation checkpoint rejects recovery without using the entry checkpoint", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["First checkpoint."] })
    const afterFirstOperation = structuredClone(h.history)
    await h.run("edit_memo", { action: "append", textItems: ["Second checkpoint."] })

    const manifest = await readPersistedFixture(h.sessionID)
    const episode = recordOf(manifest.housekeepingHistory?.[0])
    assert.ok(episode)
    const operations = episode.operations
    assert.ok(Array.isArray(operations) && operations.length >= 2)
    const firstCheckpoint = recordOf(recordOf(operations[0])?.checkpoint)
    const secondCheckpoint = recordOf(recordOf(operations[1])?.checkpoint)
    assert.ok(firstCheckpoint && secondCheckpoint)
    const firstCheckpointId = firstCheckpoint.id
    const secondCheckpointId = secondCheckpoint.id
    assert.equal(typeof firstCheckpointId, "string")
    assert.equal(typeof secondCheckpointId, "string")
    assert.notEqual(firstCheckpointId, secondCheckpointId)

    const failure = new Error("first operation checkpoint unavailable")
    const repository = createHousekeepingRepository()
    const realReadCheckpoint = repository.readCheckpoint.bind(repository)
    const readCheckpoint = t.mock.method(
        repository,
        "readCheckpoint",
        async (...args: Parameters<typeof repository.readCheckpoint>) => {
            if (args[1].checkpoint.id === firstCheckpointId) throw failure
            return realReadCheckpoint(...args)
        },
    )
    t.after(() => readCheckpoint.mock.restore())
    h.ctx.housekeepingRepository = repository

    await h.restart()
    assert.equal(await h.readMemo(), "First checkpoint.\nSecond checkpoint.")
    h.setHistory(afterFirstOperation)
    const manifestBefore = await readFile(getSessionFilePath(h.sessionID), "utf-8")
    const liveBefore = liveCheckpointSummary(h.ctx.state)

    await assert.rejects(h.readMemo(), (error) => error === failure)
    assert.equal(await readFile(getSessionFilePath(h.sessionID), "utf-8"), manifestBefore)
    assert.deepEqual(liveCheckpointSummary(h.ctx.state), liveBefore)
    assert.ok(
        readCheckpoint.mock.calls.some(
            (call) => call.arguments[1].checkpoint.id === firstCheckpointId,
        ),
    )
    h.assertSessionReads()
})

test("entry exposes returned todo data through the working memo", async (t) => {
    const h = await createHousekeepingHarness(t)
    const todos = [{ id: "todo-delta", status: "pending" }]
    h.todo.mock.mockImplementationOnce(async () => ({ data: todos }))
    await h.enter()
    assert.equal(await h.readMemo(), `# Todo status\n${JSON.stringify(todos)}`)
})

test("memo set command replaces the working memo during housekeeping", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Before command."] })
    await h.command("memo set Command memo.")
    assert.equal(await h.readMemo(), "Command memo.")
})

test("leave retains accumulated memo text", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Alpha"] })
    await h.run("edit_memo", { action: "append", textItems: ["Beta"] })
    await h.leave({ force: true })
    assert.equal(await h.readMemo(), "Alpha\nBeta")
})

test("restart and operation cuts restore staged edits and saved tool results", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    const afterEntry = structuredClone(h.history)
    const firstResult = await h.run(
        "edit_memo",
        { action: "append", textItems: ["Alpha"] },
        { callID: "delta-retry-op-1", messageID: "delta-retry-op-1-message" },
    )
    const afterFirst = structuredClone(h.history)
    const secondResult = await h.run(
        "edit_memo",
        { action: "append", textItems: ["Beta"] },
        { callID: "delta-retry-op-2", messageID: "delta-retry-op-2-message" },
    )

    await h.restart()
    assert.equal(await h.readMemo(), "Alpha\nBeta")

    h.setHistory(afterFirst)
    await h.render()
    assert.equal(await h.readMemo(), "Alpha")

    const secondRetry = await h.run(
        "edit_memo",
        { action: "append", textItems: ["Beta"] },
        { callID: "delta-retry-op-2", messageID: "delta-retry-op-2-message" },
    )
    assert.equal(secondRetry, secondResult)
    assert.equal(await h.readMemo(), "Alpha\nBeta")

    h.setHistory(afterEntry)
    await h.render()
    assert.equal(await h.readMemo(), "(memo is empty)")
    const firstRetry = await h.run(
        "edit_memo",
        { action: "append", textItems: ["Alpha"] },
        { callID: "delta-retry-op-1", messageID: "delta-retry-op-1-message" },
    )
    assert.equal(firstRetry, firstResult)
    const finalRetry = await h.run(
        "edit_memo",
        { action: "append", textItems: ["Beta"] },
        { callID: "delta-retry-op-2", messageID: "delta-retry-op-2-message" },
    )
    assert.equal(finalRetry, secondResult)
    assert.equal(await h.readMemo(), "Alpha\nBeta")

    await h.leave({ force: true })
    await h.restart()
    assert.equal(await h.readMemo(), "Alpha\nBeta")
})

test("later operation checkpoint remains usable when an earlier checkpoint is unavailable", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Alpha"] })
    const alphaReference = structuredClone(h.ctx.state.housekeeping!.reference)
    const alphaCheckpointId = alphaReference.checkpoint.id
    await h.run("edit_memo", { action: "append", textItems: ["Beta"] })
    const betaReference = structuredClone(h.ctx.state.housekeeping!.reference)
    assert.notEqual(betaReference.checkpoint.id, alphaCheckpointId)

    let alphaReads = 0
    const repository = createHousekeepingRepository()
    const realReadCheckpoint = repository.readCheckpoint.bind(repository)
    const readCheckpoint = t.mock.method(
        repository,
        "readCheckpoint",
        async (...args: Parameters<typeof repository.readCheckpoint>) => {
            if (args[1].checkpoint.id === alphaCheckpointId) {
                alphaReads++
                throw new Error("earlier operation checkpoint unavailable")
            }
            return realReadCheckpoint(...args)
        },
    )
    t.after(() => readCheckpoint.mock.restore())
    h.ctx.housekeepingRepository = repository

    await h.restart()
    assert.equal(await h.readMemo(), "Alpha\nBeta")
    assert.equal(alphaReads, 0)

    await h.leave({ force: true })
    await h.restart()
    assert.equal(await h.readMemo(), "Alpha\nBeta")
    assert.equal(alphaReads, 0)
})

test("unavailable active checkpoint prevents initialization and recovers when readable", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run("edit_memo", { action: "append", textItems: ["Delta memo."] })
    const activeReference = structuredClone(h.ctx.state.housekeeping!.reference)

    const checkpointPath = join(
        sessionDirectory(h.sessionID),
        `${activeReference.checkpoint.id}.checkpoint.json.gz`,
    )
    const unavailablePath = `${checkpointPath}.unavailable`
    await rename(checkpointPath, unavailablePath)
    const manifestBefore = await readFile(getSessionFilePath(h.sessionID), "utf-8")
    const liveBefore = liveCheckpointSummary(createSessionState())
    try {
        await assert.rejects(h.restart(), /checkpoint|not found/i)
        assert.equal(await readFile(getSessionFilePath(h.sessionID), "utf-8"), manifestBefore)
        assert.deepEqual(liveCheckpointSummary(h.ctx.state), liveBefore)
    } finally {
        await rename(unavailablePath, checkpointPath)
    }
    await h.render()
    assert.equal(await h.readMemo(), "Delta memo.")
})

test("entry and leave persist ordered distinct source message IDs without host part identities", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    const workspace = h.ctx.state.housekeeping
    assert.ok(workspace)
    const episodeId = workspace.reference.episodeId

    let manifest = await readPersistedFixture(h.sessionID)
    const active = recordOf(manifest.housekeeping)
    assert.ok(active)
    assert.equal(active.episodeId, episodeId)
    assert.equal(active.sourceMessageIds, undefined)
    let episode = (manifest.housekeepingHistory ?? [])
        .map(recordOf)
        .find((entry) => entry?.id === episodeId)
    assert.ok(episode)
    const entryId = episode.entryMessageId
    assert.ok(entryId)
    const sourceMessageIds = episode.sourceMessageIds
    assert.ok(Array.isArray(sourceMessageIds))
    assert.equal(new Set(sourceMessageIds).size, sourceMessageIds.length)
    assert.equal(sourceMessageIds.at(-1), entryId)
    assert.ok(sourceMessageIds.includes("source-1"))
    for (const legacy of ["entryPartId", "sourceParts"]) assert.equal(episode[legacy], undefined)

    await h.run("edit_memo", { action: "append", textItems: ["Memo."] })
    await h.leave({ force: true })

    manifest = await readPersistedFixture(h.sessionID)
    episode = recordOf((manifest.housekeepingHistory ?? []).at(-1))
    assert.ok(episode)
    for (const legacy of ["entryPartId", "sourceParts"]) assert.equal(episode[legacy], undefined)
    assert.equal(recordOf(episode.completed)?.leavePartId, undefined)
    const operations = episode.operations
    assert.ok(Array.isArray(operations))
    for (const operation of operations) assert.equal(recordOf(operation)?.partId, undefined)
})

test("entry checkpoint failure does not enable housekeeping mode", async (t) => {
    const h = await createHousekeepingHarness(t)
    const memoBefore = await h.readMemo()
    let rootBefore: string | undefined
    const failure = new Error("simulated entry checkpoint persistence failure")
    const repository = createHousekeepingRepository()
    const persistEntry = t.mock.fn(repository.persistEntry)
    const persistCheckpoint = t.mock.fn(async () => {
        rootBefore = await readFile(getSessionFilePath(h.sessionID), "utf-8")
        throw failure
    })
    h.ctx.housekeepingRepository = { ...repository, persistEntry, persistCheckpoint }
    const identity = {
        callID: "entry-checkpoint-failure",
        messageID: "entry-checkpoint-failure-message",
    }

    await assert.rejects(h.run("enter_housekeeping", {}, identity), (error) => error === failure)
    assert.equal(persistEntry.mock.callCount(), 1)
    assert.equal(persistCheckpoint.mock.callCount(), 1)
    assert.equal(await readFile(getSessionFilePath(h.sessionID), "utf-8"), rootBefore)
    assert.equal(await h.readMemo(), memoBefore)
    await h.guard("read")

    h.ctx.housekeepingRepository = repository
    await h.run("enter_housekeeping", {}, identity)
    await assert.rejects(h.guard("read"), /housekeeping/i)
    h.assertSessionReads()
})

test("operation checkpoint failure preserves staged edits and the edit duplication guard", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    const rootBefore = await readFile(getSessionFilePath(h.sessionID), "utf-8")
    const memoBefore = await h.readMemo()
    const failure = new Error("simulated operation checkpoint persistence failure")
    const repository = createHousekeepingRepository()
    const persistCheckpoint = t.mock.fn(async () => {
        throw failure
    })
    h.ctx.housekeepingRepository = { ...repository, persistCheckpoint }
    const identity = {
        callID: "operation-checkpoint-failure",
        messageID: "operation-checkpoint-failure-message",
    }

    await assert.rejects(
        h.run("edit_memo", { action: "append", textItems: ["Alpha."] }, identity),
        (error) => error === failure,
    )
    assert.equal(persistCheckpoint.mock.callCount(), 1)
    assert.equal(await readFile(getSessionFilePath(h.sessionID), "utf-8"), rootBefore)
    assert.equal(await h.readMemo(), memoBefore)
    await assert.rejects(h.guard("read"), /housekeeping/i)

    h.ctx.housekeepingRepository = repository
    const firstResult = await h.run(
        "edit_memo",
        { action: "append", textItems: ["Alpha."] },
        identity,
    )
    assert.equal((await h.readMemo()).match(/Alpha\./g)?.length, 1)
    const retryResult = await h.run(
        "edit_memo",
        { action: "append", textItems: ["Alpha."] },
        identity,
    )
    assert.equal(retryResult, firstResult)
    assert.equal(await h.readMemo(), "Alpha.")
    h.assertSessionReads()
})

test("application persistence failure leaves staged changes available for a later leave", async (t) => {
    const h = await createHousekeepingHarness(t)
    const entryIdentity = {
        callID: "application-failure-entry",
        messageID: "application-failure-entry-message",
    }
    await h.run("enter_housekeeping", {}, entryIdentity)
    await h.run("edit_memo", { action: "append", textItems: ["Alpha."] })
    const rootBefore = await readFile(getSessionFilePath(h.sessionID), "utf-8")
    const memoBefore = await h.readMemo()
    const failure = new Error("simulated application persistence failure")
    const repository = createHousekeepingRepository()
    const persistApplication = t.mock.fn(async () => {
        throw failure
    })
    h.ctx.housekeepingRepository = { ...repository, persistApplication }
    const leaveIdentity = {
        callID: "application-failure-leave",
        messageID: "application-failure-leave-message",
    }

    await assert.rejects(
        h.run("leave_housekeeping", { force: true }, leaveIdentity),
        (error) => error === failure,
    )
    assert.equal(persistApplication.mock.callCount(), 1)
    assert.equal(await readFile(getSessionFilePath(h.sessionID), "utf-8"), rootBefore)
    assert.equal(await h.readMemo(), memoBefore)
    const memoInjections = (await h.render())
        .flatMap((message) => message.parts)
        .filter((part) => part.type === "text" && part.text.startsWith("[Memo]\n"))
        .map((part) => part.text)
    assert.doesNotMatch(memoInjections.join("\n"), /Alpha\./)
    await assert.rejects(h.guard("read"), /housekeeping/i)

    h.ctx.housekeepingRepository = repository
    const receipt = await h.run("leave_housekeeping", { force: true }, leaveIdentity)
    assert.match(receipt, /memo updated/i)
    await h.guard("read")
    assert.equal(await h.readMemo(), memoBefore)
    await h.restart()
    assert.equal(await h.readMemo(), memoBefore)
    h.assertSessionReads()
})

for (const force of [false, true]) {
    test(`successful ${force ? "forced" : "compression"} leave rejects immediate re-entry without a new episode or draft`, async (t) => {
        const h = await createHousekeepingHarness(t)
        await h.enter()
        if (!force) await stageBlock(h)
        await h.leave({ force })

        const historyBefore = structuredClone(h.ctx.state.housekeepingHistory)
        const filesBefore = (await fsPromises.readdir(sessionDirectory(h.sessionID))).sort()
        await assert.rejects(h.enter(), assertReentryRejected)

        assert.equal(h.ctx.state.housekeeping, null)
        assert.deepEqual(h.ctx.state.housekeepingHistory, historyBefore)
        assert.deepEqual(
            (await fsPromises.readdir(sessionDirectory(h.sessionID))).sort(),
            filesBefore,
        )
    })
}

test("assistant text, reasoning, and housekeeping reads after leave do not unlock re-entry", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.leave({ force: true })

    h.addText("post-leave-assistant", "Housekeeping looks complete.", "assistant")
    appendReasoningPart(h, "post-leave-assistant", "No further maintenance is needed.")
    await h.readMemo()

    await assert.rejects(h.enter(), assertReentryRejected)
    assert.equal(h.ctx.state.housekeeping, null)
})

for (const ordinaryChild of [false, true]) {
    test(`parallel dispatch with ${ordinaryChild ? "ordinary work unlocks" : "only housekeeping reads does not unlock"} re-entry`, async (t) => {
        const h = await createHousekeepingHarness(t)
        await h.enter()
        await h.leave({ force: true })
        appendCompletedToolPart(h, "post-leave-parallel", "multi_tool_use.parallel", "parallel", {
            tool_uses: [
                { recipient_name: "functions.read_memo", parameters: {} },
                {
                    recipient_name: ordinaryChild ? "functions.read" : "functions.read_memo",
                    parameters: {},
                },
            ],
        })

        if (ordinaryChild) {
            assert.match(await h.enter(), /HOUSEKEEPING ENTRY/)
            await h.leave({ force: true })
        } else {
            await assert.rejects(h.enter(), assertReentryRejected)
        }
    })
}

test("an ordinary tool after leave unlocks re-entry", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.leave({ force: true })

    appendCompletedToolPart(h, "post-leave-read", "read", "post-leave-read-call")

    const guidance = await h.enter()
    assert.match(guidance, /HOUSEKEEPING ENTRY/)
    await h.leave({ force: true })
})

test("an ordinary tool after the leave part in the same message unlocks re-entry", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.run(
        "leave_housekeeping",
        { force: true },
        { messageID: "shared-post-leave", callID: "shared-post-leave-call" },
    )
    appendCompletedToolPart(h, "shared-post-leave", "read", "shared-post-leave-read")

    const guidance = await h.enter()
    assert.match(guidance, /HOUSEKEEPING ENTRY/)
    await h.leave({ force: true })
})

test("an ordinary tool before the leave part in the same message does not unlock re-entry", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    appendCompletedToolPart(h, "shared-pre-leave", "read", "shared-pre-leave-read")
    await h.run(
        "leave_housekeeping",
        { force: true },
        { messageID: "shared-pre-leave", callID: "shared-pre-leave-call" },
    )

    await assert.rejects(h.enter(), assertReentryRejected)
})

test("a later user message unlocks re-entry", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.leave({ force: true })

    h.addText("post-leave-user", "Continue with the next task.", "user")

    const guidance = await h.enter()
    assert.match(guidance, /HOUSEKEEPING ENTRY/)
    await h.leave({ force: true })
})

test("restart preserves rejection of re-entry without intervening work", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.enter()
    await h.leave({ force: true })

    await h.restart()

    await assert.rejects(h.enter(), assertReentryRejected)
})

test("replaying the original entry call after leave returns cached guidance instead of a re-entry rejection", async (t) => {
    const h = await createHousekeepingHarness(t)
    const identity = { callID: "entry-replay-call", messageID: "entry-replay-message" }
    const guidance = await h.run("enter_housekeeping", {}, identity)
    await h.run(
        "leave_housekeeping",
        { force: true },
        { messageID: "leave-replay-message", callID: "leave-replay-call" },
    )

    const replay = await h.run("enter_housekeeping", {}, identity)

    assert.equal(replay, guidance)
    assert.match(replay, /HOUSEKEEPING ENTRY/)
})
