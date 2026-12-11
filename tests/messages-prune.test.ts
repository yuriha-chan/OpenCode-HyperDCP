import assert from "node:assert/strict"
import test from "node:test"
import type { Part } from "@opencode-ai/sdk/v2"
import type { PluginConfig } from "../lib/config"
import { Logger } from "../lib/logger"
import { prune } from "../lib/messages/prune"
import { createSessionState, type SessionState, type WithParts } from "../lib/state"
import type { CompressionBlock } from "../lib/state/types"
import { wrapCompressedSummary } from "../lib/compress/state"
import { summaryDocument } from "../lib/summary-text"
import {
    HOUSEKEEPING_ENTRY_WITHOUT_COMPRESSION,
    projectHousekeepingHistory,
} from "../lib/housekeeping/history"
import { housekeepingHistoryEntry, type HousekeepingEpisode } from "../lib/housekeeping/episodes"
import {
    projectContextBlocks,
    injectContextSubagents,
    prepareModelContext,
    type ModelContextRequest,
} from "../lib/model-context"

const sessionID = "ses_messages_prune"

function buildConfig(): PluginConfig {
    return {
        enabled: true,
        debug: false,
        pruneNotification: "off",
        pruneNotificationType: "chat",
        commands: {
            enabled: true,
            protectedTools: [],
        },
        manualMode: {
            enabled: false,
            automaticStrategies: true,
        },
        turnProtection: {
            enabled: false,
            turns: 4,
        },
        experimental: {
            allowSubAgents: false,
            customPrompts: false,
        },
        protectedFilePatterns: [],
        compress: {
            protectSubagent: "metadata",
            mode: "range",
            permission: "allow",
            showCompression: false,
            maxContextLimit: 150000,
            minContextLimit: 50000,
            nudgeFrequency: 5,
            iterationNudgeThreshold: 15,
            nudgeForce: "soft",
            protectedTools: ["task"],
            protectTags: false,
            protectUserMessages: false,
            minCompressTokens: 0,
        },
        strategies: {
            deduplication: {
                enabled: true,
                protectedTools: [],
            },
            purgeErrors: {
                enabled: true,
                turns: 4,
                protectedTools: [],
            },
        },
    }
}

test("prune protects running executions after skills even without a compressed block", () => {
    const state = createSessionState()
    state.subagentExecutions = [
        {
            callingMessageId: "call-message",
            callId: "call-a",
            sessionId: "child-a",
            status: "running",
            title: "Investigate parser",
            steeringMessages: [],
        },
    ]
    state.protectedSkills = [
        {
            name: "Report",
            callId: "skill-a",
            input: { name: "Report" },
            title: "Report",
            output: "Skill instructions",
            metadata: {},
        },
    ]
    const messages = [userMessage("user", "model")]
    runPrune(state, messages)
    const skill = messages.findIndex((message) =>
        message.parts.some((part) => part.type === "tool"),
    )
    const protectedIndex = messages.findIndex((message) =>
        message.parts.some(
            (part) => part.type === "text" && part.text.includes("session: child-a"),
        ),
    )
    assert.ok(skill >= 0)
    assert.equal(protectedIndex, skill + 1)
    assert.match(JSON.stringify(messages[protectedIndex]), /status: running/)
    state.protectedSkills = []
    const withoutSkills = [userMessage("user", "model")]
    runPrune(state, withoutSkills)
    assert.match(JSON.stringify(withoutSkills[0]), /session: child-a/)
})

for (const host of ["v1", "v2"])
    test(`${host} prune retains terminal reports only from the last actually projected block`, () => {
        const state = createSessionState()
        for (const [id, anchor, termination] of [
            [9, "anchor-first", "terminal-first"],
            [2, "anchor-last", "terminal-last"],
            [20, "anchor-disabled", "terminal-disabled"],
        ] as const) {
            addSummary(state, id, anchor, `summary-${id}`)
            state.prune.messages.blocksById.get(id)!.effectiveMessageIds = [termination]
            state.subagentExecutions.push({
                callingMessageId: `call-${id}`,
                callId: `tool-${id}`,
                sessionId: `child-${id}`,
                title: `Execution ${id}`,
                status: "completed",
                steeringMessages: [],
                terminationMessageId: termination,
                report: `DELIVERED_${id}`,
            })
        }
        state.prune.messages.blocksById.get(20)!.activeVersionIndex = 0
        const config = buildConfig()
        config.compress.protectSubagent = "full"
        const messages = [
            userMessage("user", "model"),
            assistantMessage("anchor-first"),
            assistantMessage("anchor-last"),
            assistantMessage("anchor-disabled"),
        ]
        if (host === "v1") {
            prune(state, new Logger(false), config, messages)
            const protection = messages
                .flatMap((message) =>
                    message.parts.filter(
                        (part) => part.type === "text" && part.text.includes("Subagent execution"),
                    ),
                )
                .map((part) => (part as { text: string }).text)
                .join("\n")
            assert.match(protection, /DELIVERED_2/)
            assert.doesNotMatch(protection, /DELIVERED_9|DELIVERED_20/)
            return
        }
        const request: ModelContextRequest = {
            messages: [
                { id: "user", role: "user", content: [{ type: "text", text: "Continue" }] },
                ...["anchor-first", "anchor-last", "anchor-disabled"].map((id) => ({
                    id,
                    role: "assistant" as const,
                    content: [{ type: "text" as const, text: id }],
                })),
            ],
            options: {},
        }
        const lastSummary = projectContextBlocks(request, state, new Logger(false), config)
        injectContextSubagents(request, state, config, lastSummary)
        const v2Protection = request.messages.find((message) => message.id === "msg_dcp_subagents")
        assert.match(JSON.stringify(v2Protection), /DELIVERED_2/)
        assert.doesNotMatch(JSON.stringify(v2Protection), /DELIVERED_9|DELIVERED_20/)
        injectContextSubagents(
            request,
            state,
            { ...config, compress: { ...config.compress, protectSubagent: "none" } },
            lastSummary,
        )
        assert.equal(
            request.messages.some((message) => message.id === "msg_dcp_subagents"),
            false,
        )
    })

function textPart(id: string, text: string, extra: Record<string, unknown> = {}) {
    return {
        id,
        messageID: id,
        sessionID,
        type: "text" as const,
        text,
        ...extra,
    }
}

function userMessage(
    id: string,
    modelID: string,
    options: { empty?: boolean; ignored?: boolean } = {},
): WithParts {
    const parts = options.empty
        ? []
        : [textPart(`${id}-part`, `user ${id}`, options.ignored ? { ignored: true } : {})]

    return {
        info: {
            id,
            role: "user",
            sessionID,
            agent: `agent-${modelID}`,
            model: { providerID: "test", modelID },
            time: { created: 1 },
        } as WithParts["info"],
        parts: parts as WithParts["parts"],
    }
}

function assistantMessage(id: string): WithParts {
    return {
        info: {
            id,
            role: "assistant",
            sessionID,
            agent: "assistant",
            time: { created: 1 },
        } as WithParts["info"],
        parts: [textPart(`${id}-part`, `assistant ${id}`)],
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
        anchorMessageId: "anchor",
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

function addSummary(
    state: SessionState,
    blockId: number,
    anchorMessageId: string,
    summary: string,
): void {
    state.prune.messages.blocksById.set(blockId, makeBlock({ blockId, anchorMessageId, summary }))
    state.prune.messages.activeByAnchorMessageId.set(anchorMessageId, blockId)
    state.prune.messages.activeBlockIds.add(blockId)
}

function markPruned(state: SessionState, messageId: string): void {
    state.prune.messages.byMessageId.set(messageId, {
        tokenCount: 1,
        allBlockIds: [1],
        activeBlockIds: [1],
    })
}

function syntheticMessages(messages: WithParts[], text: string): WithParts[] {
    return messages.filter(
        (message) =>
            message.info.id.startsWith("msg_dcp_summary") &&
            message.parts.some(
                (part) =>
                    part.type === "text" && summaryDocument(part.text) === summaryDocument(text),
            ),
    )
}

function syntheticModel(message: WithParts): string | undefined {
    return (message.info as { model?: { modelID?: string } }).model?.modelID
}

function runPrune(state: SessionState, messages: WithParts[]): void {
    prune(state, new Logger(false), buildConfig(), messages)
}

for (const host of ["v1", "v2"]) {
    test(`${host} context owns wrappers for a plain rewritten document`, () => {
        const state = createSessionState()
        addSummary(state, 1, "anchor", wrapCompressedSummary(1, "Original", "m0001"))
        const block = state.prune.messages.blocksById.get(1)!
        block.summaryVersions = ["## Edited\nDocument body."]
        block.activeVersionIndex = 2
        const expected = wrapCompressedSummary(1, block.summaryVersions[0]!, "m0001-m0001")
        if (host === "v1") {
            const messages = [userMessage("user", "model"), assistantMessage("anchor")]
            runPrune(state, messages)
            assert.equal(
                messages.filter(
                    (message) =>
                        message.info.id.startsWith("msg_dcp_summary") &&
                        message.parts.some(
                            (part) => part.type === "text" && part.text === expected,
                        ),
                ).length,
                1,
            )
        } else {
            const request: ModelContextRequest = {
                messages: [
                    { id: "user", role: "user", content: [{ type: "text", text: "Question" }] },
                    {
                        id: "anchor",
                        role: "assistant",
                        content: [{ type: "text", text: "Answer" }],
                    },
                ],
                options: {},
            }
            projectContextBlocks(request, state, new Logger(false), buildConfig())
            assert.ok(
                request.messages.some((message) =>
                    message.content.some((part) => part.type === "text" && part.text === expected),
                ),
            )
        }
        assert.equal(block.summaryVersions[0], "## Edited\nDocument body.")
    })
}

test("prune summary skips empty and ignored user messages", () => {
    const state = createSessionState()
    const messages: WithParts[] = [
        userMessage("user-eligible", "model-eligible"),
        userMessage("user-ignored", "model-ignored", { ignored: true }),
        userMessage("user-empty", "model-empty", { empty: true }),
        assistantMessage("assistant-1"),
        assistantMessage("anchor-1"),
    ]
    addSummary(state, 1, "anchor-1", "summary after ignored users")
    markPruned(state, "anchor-1")

    runPrune(state, messages)

    const summaries = syntheticMessages(messages, "summary after ignored users")
    assert.equal(summaries.length, 1)
    assert.equal(syntheticModel(summaries[0]!), "model-eligible")
})

test("prune summary includes an eligible user at the anchor message", () => {
    const state = createSessionState()
    const messages: WithParts[] = [
        userMessage("user-1", "model-1"),
        assistantMessage("assistant-1"),
        userMessage("user-2", "model-2"),
    ]
    addSummary(state, 1, "user-2", "inclusive summary")

    runPrune(state, messages)

    const summaries = syntheticMessages(messages, "inclusive summary")
    assert.equal(summaries.length, 1)
    assert.equal(syntheticModel(summaries[0]!), "model-2")
    assert.equal(messages.indexOf(summaries[0]!), 2)
    assert.equal(messages[3]?.info.id, "user-2")
})

test("pruned user message still serves as the synthetic summary base", () => {
    const state = createSessionState()
    const messages: WithParts[] = [
        userMessage("user-1", "model-1"),
        assistantMessage("assistant-1"),
        userMessage("user-2", "model-2"),
        assistantMessage("assistant-2"),
        assistantMessage("anchor-1"),
    ]
    addSummary(state, 1, "anchor-1", "summary after pruned user")
    markPruned(state, "user-2")
    markPruned(state, "anchor-1")

    runPrune(state, messages)

    const summaries = syntheticMessages(messages, "summary after pruned user")
    assert.equal(summaries.length, 1)
    assert.equal(syntheticModel(summaries[0]!), "model-2")
    assert.equal(
        messages.some((message) => message.info.id === "user-2"),
        false,
    )
})

test("prune summary is skipped when no eligible user message exists", () => {
    const state = createSessionState()
    const messages: WithParts[] = [assistantMessage("assistant-1"), assistantMessage("anchor-1")]
    addSummary(state, 1, "anchor-1", "summary without user")

    runPrune(state, messages)

    assert.equal(syntheticMessages(messages, "summary without user").length, 0)
    assert.deepEqual(
        messages.map((message) => message.info.id),
        ["assistant-1", "anchor-1"],
    )
})

test("prune places multiple summaries and the memo after the last summary", () => {
    const state = createSessionState()
    const messages: WithParts[] = [
        userMessage("user-1", "model-1"),
        assistantMessage("assistant-1"),
        assistantMessage("anchor-1"),
        userMessage("user-2", "model-2"),
        assistantMessage("assistant-2"),
        assistantMessage("anchor-2"),
    ]
    state.memo = ["Remember alpha"]
    addSummary(state, 1, "anchor-1", "first summary")
    addSummary(state, 2, "anchor-2", "second summary")
    markPruned(state, "anchor-1")
    markPruned(state, "anchor-2")

    runPrune(state, messages)

    const first = syntheticMessages(messages, "first summary")
    const second = syntheticMessages(messages, "second summary")
    const memo = syntheticMessages(messages, "[Memo]\nRemember alpha")
    assert.equal(first.length, 1)
    assert.equal(second.length, 1)
    assert.equal(memo.length, 1)
    assert.equal(syntheticModel(first[0]!), "model-1")
    assert.equal(syntheticModel(second[0]!), "model-2")
    assert.equal(syntheticModel(memo[0]!), "model-2")
    assert.deepEqual(
        messages.map((message) => message.info.id),
        [
            "user-1",
            "assistant-1",
            first[0]!.info.id,
            "user-2",
            "assistant-2",
            second[0]!.info.id,
            memo[0]!.info.id,
        ],
    )
})

test("prune unshifts the memo when no summary is injected", () => {
    const state = createSessionState()
    const messages: WithParts[] = [
        userMessage("user-1", "model-1"),
        assistantMessage("assistant-1"),
    ]
    state.memo = ["Remember beta"]

    runPrune(state, messages)

    const memo = syntheticMessages(messages, "[Memo]\nRemember beta")
    assert.equal(memo.length, 1)
    assert.equal(syntheticModel(memo[0]!), "model-1")
    assert.deepEqual(
        messages.map((message) => message.info.id),
        [memo[0]!.info.id, "user-1", "assistant-1"],
    )
})

test("prune keeps first-occurrence lookup for a repeated message object", () => {
    const state = createSessionState()
    const repeated = assistantMessage("assistant-repeat")
    const messages: WithParts[] = [
        userMessage("user-1", "model-1"),
        repeated,
        userMessage("user-2", "model-2"),
        repeated,
    ]
    addSummary(state, 1, "assistant-repeat", "repeated anchor summary")
    markPruned(state, "assistant-repeat")

    runPrune(state, messages)

    const summaries = syntheticMessages(messages, "repeated anchor summary")
    assert.equal(summaries.length, 2)
    assert.equal(syntheticModel(summaries[0]!), "model-1")
    assert.equal(syntheticModel(summaries[1]!), "model-1")
    assert.deepEqual(
        messages.map((message) => message.info.id),
        ["user-1", summaries[0]!.info.id, "user-2", summaries[1]!.info.id],
    )
})

function completedHousekeepingEpisode(): HousekeepingEpisode {
    return {
        id: "episode-entry",
        sessionId: sessionID,
        entryMessageId: "entry-message",
        entryCallId: "entry",
        entryCreatedAt: 1,
        sourceMessageIds: ["user-1"],
        baseRevision: 0,
        reference: {
            episodeId: "episode-entry",
            entry: { kind: "entry", id: "entry-1" },
            checkpoint: { kind: "checkpoint", id: "entry-checkpoint" },
        },
        entryCheckpoint: { kind: "checkpoint", id: "entry-checkpoint" },
        operations: [],
        completed: {
            leaveMessageId: "leave-message",
            leaveCallId: "leave-call",
            receipt: "maintenance committed",
            commitRevision: 1,
            application: { kind: "application", id: "application-1" },
        },
    }
}

function v1TextPart(messageID: string, id: string, text: string): Part {
    return { id, messageID, sessionID, type: "text", text } as unknown as Part
}

function v1ToolPart(
    messageID: string,
    id: string,
    callID: string,
    tool: string,
    output: string,
): Part {
    return {
        id,
        messageID,
        sessionID,
        type: "tool",
        tool,
        callID,
        state: {
            status: "completed",
            input: {},
            output,
            title: `raw-${tool}-title`,
            metadata: {},
            time: { start: 1, end: 2 },
        },
    } as unknown as Part
}

function v1AssistantMessage(id: string, parts: Part[]): WithParts {
    return {
        info: {
            id,
            role: "assistant",
            sessionID,
            agent: "assistant",
            time: { created: 1 },
        } as WithParts["info"],
        parts,
    }
}

function v1HousekeepingCase(options: { covered: boolean; entryFirst?: boolean }) {
    const state = createSessionState()
    state.housekeepingHistory = [completedHousekeepingEpisode()]
    const entry = v1ToolPart(
        "entry-message",
        "entry-part",
        "entry",
        "enter_housekeeping",
        "raw entry guidance",
    )
    const read = v1ToolPart(
        "entry-message",
        "entry-read-part",
        "entry-read",
        "read",
        "entry read output",
    )
    const entryParts = [
        v1TextPart("entry-message", "entry-text", "ordinary entry reasoning"),
        ...(options.entryFirst === false ? [read, entry] : [entry, read]),
    ]
    const messages: WithParts[] = [
        userMessage("user-1", "model-1"),
        v1AssistantMessage("entry-message", entryParts),
        v1AssistantMessage("interior-message", [
            v1TextPart("interior-message", "interior-text", "interior thinking"),
            v1ToolPart(
                "interior-message",
                "memo-part",
                "memo-call",
                "edit_memo",
                "interior operation detail",
            ),
        ]),
        v1AssistantMessage("leave-message", [
            v1TextPart("leave-message", "leave-text", "leave thinking"),
            v1ToolPart(
                "leave-message",
                "leave-part",
                "leave-call",
                "leave_housekeeping",
                "raw leave output",
            ),
            v1ToolPart("leave-message", "post-part", "post-call", "read", "leave sibling output"),
        ]),
        assistantMessage("after-message"),
    ]
    if (options.covered) {
        addSummary(state, 1, "entry-message", "summary of entry work")
        markPruned(state, "entry-message")
    }
    const projected = projectHousekeepingHistory(
        messages,
        state.housekeepingHistory.map(housekeepingHistoryEntry),
    )
    prune(state, new Logger(false), buildConfig(), projected)
    return { state, messages: projected }
}

function v1Tool(messages: WithParts[], callID: string): Part | undefined {
    return messages
        .flatMap((message) => message.parts)
        .find((part) => part.type === "tool" && part.callID === callID)
}

function v1Output(part: Part | undefined): string | undefined {
    return part?.type === "tool" && part.state.status === "completed"
        ? part.state.output
        : undefined
}

function v1Title(part: Part | undefined): string | undefined {
    return part?.type === "tool" && part.state.status === "completed" ? part.state.title : undefined
}

function v1Visible(messages: WithParts[]): string {
    return messages
        .flatMap((message) =>
            message.parts.map((part) => {
                if (part.type === "text" || part.type === "reasoning") return part.text
                if (part.type === "tool" && part.state.status === "completed")
                    return part.state.output
                return ""
            }),
        )
        .join("\n")
}

for (const entryFirst of [true, false])
    test(`v1 prune preserves the completed entry boundary under coverage of a mixed entry message (${entryFirst ? "entry-first" : "read-first"})`, () => {
        const { messages } = v1HousekeepingCase({ covered: true, entryFirst })
        const entry = v1Tool(messages, "entry")
        assert.ok(entry, "completed entry call must survive coverage of its mixed message")
        assert.equal(v1Output(entry), HOUSEKEEPING_ENTRY_WITHOUT_COMPRESSION)
        assert.equal(v1Title(entry), "Housekeeping entry")
        const leave = v1Tool(messages, "leave-call")
        assert.ok(leave, "successful leave call must survive")
        assert.equal(v1Output(leave), "maintenance committed")
        assert.equal(v1Title(leave), "Housekeeping receipt")

        const visible = v1Visible(messages)
        assert.doesNotMatch(visible, /ordinary entry reasoning/)
        assert.equal(v1Tool(messages, "entry-read"), undefined)
        assert.doesNotMatch(visible, /entry read output/)
        assert.doesNotMatch(visible, /interior thinking/)
        assert.doesNotMatch(visible, /interior operation detail/)
        assert.doesNotMatch(visible, /leave thinking/)
        assert.equal(v1Tool(messages, "post-call"), undefined)
        assert.doesNotMatch(visible, /leave sibling output/)
        assert.match(visible, /assistant after-message/)

        assert.equal(syntheticMessages(messages, "summary of entry work").length, 1)
        const userIndex = messages.findIndex((message) => message.info.id === "user-1")
        const summaryIndex = messages.findIndex((message) =>
            message.info.id.startsWith("msg_dcp_summary"),
        )
        const entryIndex = messages.findIndex((message) =>
            message.parts.some((part) => part.type === "tool" && part.callID === "entry"),
        )
        const leaveIndex = messages.findIndex((message) =>
            message.parts.some((part) => part.type === "tool" && part.callID === "leave-call"),
        )
        const afterIndex = messages.findIndex((message) => message.info.id === "after-message")
        assert.ok(userIndex >= 0 && userIndex < summaryIndex, "summary follows the eligible user")
        assert.ok(summaryIndex < entryIndex, "summary occupies the original entry anchor slot")
        assert.ok(summaryIndex < afterIndex, "summary stays before later ordinary content")
        assert.ok(entryIndex >= 0 && entryIndex < leaveIndex, "entry precedes leave")
        assert.ok(leaveIndex < afterIndex, "leave precedes later ordinary content")

        const repeat = v1HousekeepingCase({ covered: true, entryFirst })
        assert.equal(
            v1Visible(repeat.messages),
            visible,
            "repeated fresh projection is deterministic",
        )
    })

test("v1 uncovered mixed entry message keeps ordinary entry siblings", () => {
    const { messages } = v1HousekeepingCase({ covered: false, entryFirst: true })
    const entry = v1Tool(messages, "entry")
    assert.equal(v1Output(entry), HOUSEKEEPING_ENTRY_WITHOUT_COMPRESSION)
    assert.equal(v1Output(v1Tool(messages, "leave-call")), "maintenance committed")
    const sibling = v1Tool(messages, "entry-read")
    assert.ok(sibling)
    assert.equal(v1Output(sibling), "entry read output")
    const visible = v1Visible(messages)
    assert.match(visible, /ordinary entry reasoning/)
    assert.doesNotMatch(visible, /interior thinking/)
    assert.doesNotMatch(visible, /leave thinking/)
})

type V2Message = ModelContextRequest["messages"][number]
type V2Content = V2Message["content"]

function v2Text(text: string): V2Content[number] {
    return { type: "text", text }
}

function v2Call(id: string, name: string): V2Content[number] {
    return { type: "tool-call", id, name, input: {} }
}

function v2Result(id: string, name: string, value: string): V2Content[number] {
    return { type: "tool-result", id, name, result: { type: "text", value } }
}

function v2HousekeepingCase(options: {
    covered: boolean
    entryFirst?: boolean
}): ModelContextRequest {
    const state = createSessionState()
    state.housekeepingHistory = [completedHousekeepingEpisode()]
    const entryContent: V2Content =
        options.entryFirst === false
            ? [
                  v2Text("ordinary entry reasoning"),
                  v2Call("entry-read", "read"),
                  v2Call("entry", "enter_housekeeping"),
              ]
            : [
                  v2Text("ordinary entry reasoning"),
                  v2Call("entry", "enter_housekeeping"),
                  v2Call("entry-read", "read"),
              ]
    const request: ModelContextRequest = {
        options: {},
        messages: [
            { id: "user-1", role: "user", content: [v2Text("user user-1")] },
            { id: "entry-message", role: "assistant", content: entryContent },
            {
                role: "tool",
                content: [v2Result("entry", "enter_housekeeping", "raw entry guidance")],
            },
            { role: "tool", content: [v2Result("entry-read", "read", "entry read output")] },
            {
                id: "interior-message",
                role: "assistant",
                content: [v2Text("interior thinking"), v2Call("memo-call", "edit_memo")],
            },
            {
                role: "tool",
                content: [v2Result("memo-call", "edit_memo", "interior operation detail")],
            },
            {
                id: "leave-message",
                role: "assistant",
                content: [
                    v2Text("leave thinking"),
                    v2Call("leave-call", "leave_housekeeping"),
                    v2Call("post-call", "read"),
                ],
            },
            {
                role: "tool",
                content: [v2Result("leave-call", "leave_housekeeping", "raw leave output")],
            },
            { role: "tool", content: [v2Result("post-call", "read", "leave sibling output")] },
            { id: "after-message", role: "assistant", content: [v2Text("ordinary after")] },
        ],
    }
    if (options.covered) {
        addSummary(state, 1, "entry-message", "summary of entry work")
        markPruned(state, "entry-message")
    }
    prepareModelContext(request, state.housekeepingHistory.map(housekeepingHistoryEntry))
    projectContextBlocks(request, state, new Logger(false), buildConfig())
    return request
}

function v2CallPart(request: ModelContextRequest, id: string): V2Content[number] | undefined {
    return request.messages
        .flatMap((message) => message.content)
        .find((part) => part.type === "tool-call" && part.id === id)
}

function v2ResultValue(request: ModelContextRequest, id: string): string | undefined {
    const part = request.messages
        .flatMap((message) => message.content)
        .find((candidate) => candidate.type === "tool-result" && candidate.id === id)
    return part?.type === "tool-result" && part.result.type === "text"
        ? part.result.value
        : undefined
}

function v2Visible(request: ModelContextRequest): string {
    return request.messages
        .flatMap((message) =>
            message.content.map((part) => {
                if (part.type === "text") return part.text
                if (part.type === "tool-call") return `${part.id}:${part.name}`
                if (part.type === "tool-result")
                    return part.result.type === "text" ? part.result.value : ""
                return ""
            }),
        )
        .join("\n")
}

for (const entryFirst of [true, false])
    test(`v2 block projection preserves the completed entry boundary across split messages (${entryFirst ? "entry-first" : "read-first"})`, () => {
        const request = v2HousekeepingCase({ covered: true, entryFirst })
        const entry = v2CallPart(request, "entry")
        assert.ok(entry, "completed entry call must survive coverage of its mixed message")
        assert.equal(entry.type === "tool-call" ? entry.name : undefined, "enter_housekeeping")
        assert.equal(v2ResultValue(request, "entry"), HOUSEKEEPING_ENTRY_WITHOUT_COMPRESSION)
        const leave = v2CallPart(request, "leave-call")
        assert.ok(leave, "successful leave call must survive")
        assert.equal(leave.type === "tool-call" ? leave.name : undefined, "leave_housekeeping")
        assert.equal(v2ResultValue(request, "leave-call"), "maintenance committed")

        const visible = v2Visible(request)
        assert.equal(v2CallPart(request, "entry-read"), undefined)
        assert.equal(v2ResultValue(request, "entry-read"), undefined)
        assert.doesNotMatch(visible, /ordinary entry reasoning/)
        assert.doesNotMatch(visible, /entry read output/)
        assert.doesNotMatch(visible, /interior thinking/)
        assert.doesNotMatch(visible, /interior operation detail/)
        assert.doesNotMatch(visible, /leave thinking/)
        assert.equal(v2CallPart(request, "post-call"), undefined)
        assert.doesNotMatch(visible, /leave sibling output/)
        assert.match(visible, /ordinary after/)

        const summaries = request.messages.filter((message) =>
            message.id?.startsWith("msg_dcp_block_"),
        )
        assert.equal(summaries.length, 1)
        assert.match(JSON.stringify(summaries[0]), /summary of entry work/)

        const userIndex = request.messages.findIndex((message) => message.id === "user-1")
        const summaryIndex = request.messages.findIndex((message) =>
            message.id?.startsWith("msg_dcp_block_"),
        )
        const entryIndex = request.messages.findIndex((message) =>
            message.content.some((part) => part.type === "tool-call" && part.id === "entry"),
        )
        const leaveIndex = request.messages.findIndex((message) =>
            message.content.some((part) => part.type === "tool-call" && part.id === "leave-call"),
        )
        const afterIndex = request.messages.findIndex((message) => message.id === "after-message")
        assert.ok(userIndex >= 0 && userIndex < summaryIndex, "summary follows the eligible user")
        assert.ok(summaryIndex < entryIndex, "summary occupies the original entry anchor slot")
        assert.ok(summaryIndex < afterIndex, "summary stays before later ordinary content")
        assert.ok(entryIndex >= 0 && entryIndex < leaveIndex, "entry precedes leave")
        assert.ok(leaveIndex < afterIndex, "leave precedes later ordinary content")

        const repeat = v2HousekeepingCase({ covered: true, entryFirst })
        assert.equal(v2Visible(repeat), visible, "repeated fresh projection is deterministic")
    })

test("v2 uncovered mixed entry message keeps ordinary entry siblings across split messages", () => {
    const request = v2HousekeepingCase({ covered: false, entryFirst: true })
    assert.equal(v2ResultValue(request, "entry"), HOUSEKEEPING_ENTRY_WITHOUT_COMPRESSION)
    assert.equal(v2ResultValue(request, "leave-call"), "maintenance committed")
    assert.ok(v2CallPart(request, "entry-read"))
    assert.equal(v2ResultValue(request, "entry-read"), "entry read output")
    const visible = v2Visible(request)
    assert.match(visible, /ordinary entry reasoning/)
    assert.doesNotMatch(visible, /interior thinking/)
    assert.doesNotMatch(visible, /leave thinking/)
})

test("v2 block projection removes empty covered containers after handling their summary anchor", () => {
    const state = createSessionState()
    addSummary(state, 1, "empty-anchor", "Summary at empty source slot.")
    markPruned(state, "empty-anchor")
    const request: ModelContextRequest = {
        options: {},
        messages: [
            { id: "user", role: "user", content: [{ type: "text", text: "Continue" }] },
            { id: "empty-anchor", role: "assistant", content: [] },
        ],
    }
    projectContextBlocks(request, state, new Logger(false), buildConfig())
    assert.equal(
        request.messages.some((message) => message.id === "empty-anchor"),
        false,
    )
    assert.match(v2Visible(request), /Summary at empty source slot\./)
})
