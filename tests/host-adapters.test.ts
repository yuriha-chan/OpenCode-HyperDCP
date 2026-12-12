import "./helpers/storage-env"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import test, { type TestContext } from "node:test"
import server from "../index"
import v2ServerDefinition from "../server"
import { getSessionFilePath } from "../lib/paths"
import { formatMessageIdTag } from "../lib/message-ids"
import type { SkillContext, WithParts } from "../lib/state"
import { RECALL_COMPRESSED, RECALL_FORMAT_EXTENSION } from "../lib/prompts/recall"
import { createSkillExecuteAfterHandler } from "../lib/skills"
import { HOUSEKEEPING_ENTRY_WITHOUT_COMPRESSION } from "../lib/housekeeping/history"
import {
    createHousekeepingRepository,
    type HousekeepingEpisodeRef,
} from "../lib/housekeeping/repository"
import { readStagedBlock, readStagedBlocks } from "../lib/housekeeping/reads"
import type { WorkingBlock } from "../lib/housekeeping/staging-block"
import { wrapCompressedSummary } from "../lib/summary-text"
import {
    addOrdinaryWorkAfterLeave,
    commitBlock as seedCommittedBlock,
    createHousekeepingHarness,
    ordinaryMessage,
    stageBlock,
} from "./helpers/housekeeping"
import {
    compressDisabledByOpencode,
    hasExplicitToolPermission,
    resolveEffectiveCompressPermission,
} from "../lib/host-permissions"

type HostHarness = Awaited<ReturnType<typeof createHousekeepingHarness>>

async function commitBlock(h: HostHarness, summary?: string): Promise<void> {
    await seedCommittedBlock(h, summary)
    addOrdinaryWorkAfterLeave(h, `commit-work-${h.history.length}`)
}

async function createServerHooks(t: TestContext, permission = "allow") {
    const h = await createHousekeepingHarness(t)
    await mkdir(join(h.root, ".opencode"))
    await writeFile(
        join(h.root, ".opencode", "dcp.json"),
        JSON.stringify({
            enabled: true,
            autoUpdate: false,
            debug: false,
            compress: { permission },
            experimental: { customPrompts: false },
        }),
    )
    const hooks = await server({ client: h.client, directory: h.root } as any)
    return { h, hooks }
}

type V2Message = Record<string, any>

type V2PermissionRule = {
    action: string
    resource: string
    effect: "allow" | "ask" | "deny"
}

interface V2HarnessOptions {
    root: string
    sessionID: string
    contextMessages?: V2Message[]
    sessionInfo?: Record<string, unknown>
    enabled?: boolean
    compressPermission?: "allow" | "ask" | "deny"
    compressMode?: "message" | "range"
    nudgeForce?: "strong" | "soft"
    maxContextLimit?: number | `${number}%`
    maxToolOutputChars?: number
    models?: Array<{ id: string; providerID: string; limit: { context: number } }>
    skills?: Array<{ id: string; name: string }>
    skillListError?: Error
    allowSubAgents?: boolean
    manualModeEnabled?: boolean
    customPrompts?: boolean
    commandsEnabled?: boolean
    commandSurface?: boolean
    pruneNotification?: "off" | "minimal" | "detailed"
    pruneNotificationType?: "chat" | "toast"
    showCompression?: boolean
    allowedTools?: string[]
    agentID?: string
    agentRules?: V2PermissionRule[]
    contextError?: Error
    getError?: Error
    agentError?: Error
    assertError?: Error
}

function v2ToolCallMessage(
    _sessionID: string,
    messageID: string,
    callID: string,
    name: string,
    input: Record<string, unknown>,
    options: {
        status?: "running" | "completed" | "error"
        text?: string
        metadata?: Record<string, unknown>
        created?: number
    } = {},
): V2Message {
    const created = options.created ?? 1
    const status = options.status ?? "completed"
    const state =
        status === "completed"
            ? {
                  status,
                  input,
                  content: [{ type: "text", text: options.text ?? "" }],
                  metadata: options.metadata ?? {},
              }
            : status === "error"
              ? {
                    status,
                    input,
                    error: { type: "unknown", message: options.text ?? "" },
                    metadata: options.metadata ?? {},
                }
              : { status, input, metadata: options.metadata ?? {} }
    return {
        id: messageID,
        type: "assistant",
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        content: [
            {
                type: "tool",
                id: callID,
                name,
                state,
                time: { created, ...(status === "running" ? {} : { completed: created + 1 }) },
            },
        ],
        time: { created },
    }
}

let v2FixtureCounter = 0

function nextV2FixtureSuffix(): string {
    v2FixtureCounter += 1
    return String(v2FixtureCounter)
}

function v2FixtureMessages(sessionID: string): WithParts[] {
    return [
        ordinaryMessage(sessionID, "msg_source_1", "user", "Investigate the parser boundary."),
        ordinaryMessage(
            sessionID,
            "msg_source_2",
            "assistant",
            "The parser accepts an empty record.",
        ),
        ordinaryMessage(sessionID, "msg_source_3", "user", "Keep the newline constraint."),
        ordinaryMessage(sessionID, "msg_source_4", "assistant", "Use the documented parser API."),
    ]
}

function v2ToolPart(part: any): V2Message {
    const state = part.state ?? {}
    const time: Record<string, number> = { created: state.time?.start ?? 1 }
    if (state.time?.end !== undefined) time.completed = state.time.end
    if (state.status === "completed")
        return {
            type: "tool",
            id: part.callID,
            name: part.tool,
            state: {
                status: "completed",
                input: state.input ?? {},
                content: [
                    { type: "text", text: typeof state.output === "string" ? state.output : "" },
                ],
            },
            time,
        }
    if (state.status === "error")
        return {
            type: "tool",
            id: part.callID,
            name: part.tool,
            state: {
                status: "error",
                input: state.input ?? {},
                error: { type: "unknown", message: String(state.error) },
            },
            time,
        }
    return {
        type: "tool",
        id: part.callID,
        name: part.tool,
        state: { status: "running", input: state.input ?? {}, metadata: {} },
        time,
    }
}

function toV2History(messages: WithParts[]): V2Message[] {
    return messages.map((message) => {
        const created = message.info.time?.created ?? 1
        if (message.info.role === "user")
            return {
                id: message.info.id,
                type: "user",
                text: message.parts
                    .filter((part) => part.type === "text")
                    .map((part) => part.text)
                    .join("\n"),
                time: { created },
            }
        const info = message.info as any
        return {
            id: message.info.id,
            type: "assistant",
            agent: info.agent ?? "assistant",
            model: {
                providerID: info.model?.providerID ?? "test",
                id: info.model?.modelID ?? "test",
            },
            content: message.parts.flatMap((part) => {
                if (part.type === "text") return [{ type: "text", text: part.text }]
                if (part.type === "reasoning") return [{ type: "reasoning", text: part.text }]
                if (part.type === "tool") return [v2ToolPart(part)]
                return []
            }),
            time: { created },
        }
    })
}

function v2Compaction(status: "running" | "completed" | "failed", created: number): V2Message {
    const base = {
        id: `msg_compaction_${status}_${created}`,
        type: "compaction",
        status,
        reason: "auto",
        time: { created },
    }
    if (status === "failed")
        return { ...base, error: { type: "unknown", message: "compaction failed" } }
    return { ...base, summary: `${status} compaction summary` }
}

async function writeV2Config(
    root: string,
    options: Pick<
        V2HarnessOptions,
        | "enabled"
        | "compressPermission"
        | "compressMode"
        | "nudgeForce"
        | "maxContextLimit"
        | "maxToolOutputChars"
        | "allowSubAgents"
        | "manualModeEnabled"
        | "customPrompts"
        | "commandsEnabled"
        | "pruneNotification"
        | "pruneNotificationType"
        | "showCompression"
        | "allowedTools"
    >,
): Promise<void> {
    await mkdir(join(root, ".opencode"), { recursive: true })
    await writeFile(
        join(root, ".opencode", "dcp.json"),
        JSON.stringify({
            enabled: options.enabled ?? true,
            autoUpdate: false,
            debug: false,
            ...(options.pruneNotification === undefined
                ? {}
                : { pruneNotification: options.pruneNotification }),
            ...(options.pruneNotificationType === undefined
                ? {}
                : { pruneNotificationType: options.pruneNotificationType }),
            commands: { enabled: options.commandsEnabled ?? true },
            compress: {
                permission: options.compressPermission ?? "allow",
                showCompression: options.showCompression ?? false,
                ...(options.maxToolOutputChars === undefined
                    ? {}
                    : { maxToolOutputChars: options.maxToolOutputChars }),
                ...(options.compressMode
                    ? { mode: options.compressMode, minCompressTokens: 0 }
                    : {}),
                ...(options.nudgeForce
                    ? { nudgeForce: options.nudgeForce, minContextLimit: 0 }
                    : {}),
                ...(options.maxContextLimit !== undefined
                    ? { maxContextLimit: options.maxContextLimit }
                    : {}),
            },
            manualMode: { enabled: options.manualModeEnabled ?? false },
            housekeeping: { allowedTools: options.allowedTools ?? [] },
            experimental: {
                allowSubAgents: options.allowSubAgents ?? false,
                customPrompts: options.customPrompts ?? false,
            },
        }),
    )
}

async function createV2Harness(t: TestContext, options: V2HarnessOptions) {
    await writeV2Config(options.root, options)
    const definitions: any[] = []
    const hostSkillExecute = t.mock.fn(async () => ({ content: "Host skill output" }))
    if (options.skills)
        definitions.push({
            name: "skill",
            description: "Host skill loader",
            input: { hostSchema: true },
            execute: hostSkillExecute,
        })
    const listSkills = t.mock.fn(async (_input: { location: { directory: string } }) => {
        if (options.skillListError) throw options.skillListError
        return {
            location: { directory: options.root },
            data: structuredClone(options.skills ?? []),
        }
    })
    const histories = new Map<string, V2Message[]>([
        [options.sessionID, structuredClone(options.contextMessages ?? [])],
    ])
    const sessionInfos = new Map<string, Record<string, unknown>>([
        [
            options.sessionID,
            structuredClone(options.sessionInfo ?? { id: options.sessionID, parentID: undefined }),
        ],
    ])
    let contextError = options.contextError
    let getError = options.getError
    let agentError = options.agentError
    let assertError = options.assertError
    let agentRules = structuredClone(
        options.agentRules ?? [{ action: "*", resource: "*", effect: "allow" as const }],
    )
    const context = t.mock.fn(async (input: { sessionID: string }) => {
        if (contextError) throw contextError
        return structuredClone(histories.get(input.sessionID) ?? [])
    })
    const get = t.mock.fn(async (input: { sessionID: string }) => {
        if (getError) throw getError
        return structuredClone(sessionInfos.get(input.sessionID) ?? { id: input.sessionID })
    })
    const getAgent = t.mock.fn(async (input: { agentID: string }) => {
        if (agentError) throw agentError
        return {
            location: { directory: options.root },
            data: {
                id: input.agentID,
                name: input.agentID,
                request: { settings: {}, headers: {}, body: {} },
                mode: "primary",
                hidden: false,
                permissions: structuredClone(agentRules),
            },
        }
    })
    const assertPermission = t.mock.fn(async (_input: unknown) => {
        if (assertError) throw assertError
    })
    const sessionHooks = new Map<string, (input: unknown) => unknown>()
    const hook = t.mock.fn(async (name: string, callback: (input: unknown) => unknown) => {
        sessionHooks.set(name, callback)
        return { dispose: async () => {} }
    })
    const toolHooks = new Map<string, (input: any) => unknown>()
    const toolHook = t.mock.fn(async (name: string, callback: (input: unknown) => unknown) => {
        toolHooks.set(name, callback)
        return { dispose: async () => {} }
    })
    const add = t.mock.fn((definition: any) => {
        definitions.push(definition)
    })
    const editor = {
        add,
        list: () => definitions,
        get: (id: string) => definitions.find((definition) => definition.name === id),
        remove: (id: string) => {
            const index = definitions.findIndex((definition) => definition.name === id)
            if (index >= 0) definitions.splice(index, 1)
        },
        update: (id: string, update: (definition: any) => void) => {
            const definition = definitions.find((entry) => entry.name === id)
            if (definition) update(definition)
        },
        namespace: () => {},
    }
    const transform = t.mock.fn(async (callback: (input: typeof editor) => void) => {
        callback(editor)
        return { dispose: async () => {} }
    })
    const commandDefinitions: any[] = []
    const commandAdd = t.mock.fn((definition: any) => {
        commandDefinitions.push(definition)
    })
    const commandTransform = t.mock.fn(
        async (callback: (input: { add: (definition: any) => void }) => void) => {
            callback({ add: commandAdd })
            return { dispose: async () => {} }
        },
    )
    const prompt = t.mock.fn(async (input: Record<string, unknown>) => ({
        id: String(input.id ?? "msg_native_prompt"),
        sessionID: String(input.sessionID),
        time: { created: 1 },
        type: "user",
        payload: {},
        delivery: input.delivery ?? "steer",
    }))
    const synthetic = t.mock.fn(async (input: Record<string, unknown>) => ({
        id: String(input.id ?? "msg_native_synthetic"),
        sessionID: String(input.sessionID),
        time: { created: 1 },
        type: "synthetic",
        payload: {},
        delivery: input.delivery ?? "steer",
    }))
    const rpcRegistrations: Array<{ definition: any; handlers: any }> = []
    const toastEvents: any[] = []
    const rpcRegister = t.mock.fn(async (definition: any, handlers: any) => {
        rpcRegistrations.push({ definition, handlers })
        return {
            dispose: async () => {},
            events: {
                emit: async (...args: any[]) => {
                    if (args[0] === "toast") toastEvents.push(args[1])
                },
            },
        }
    })
    const host = {
        location: { directory: options.root },
        session: {
            hook,
            context,
            get,
            ...(options.commandSurface ? { prompt, synthetic } : {}),
        },
        agent: { get: getAgent },
        model: {
            list: t.mock.fn(async (_input: { location: { directory: string } }) => ({
                location: { directory: options.root },
                data: options.models ?? [],
            })),
        },
        permission: { assert: assertPermission },
        tool: { transform, hook: toolHook },
        command: { transform: commandTransform },
        skill: { list: listSkills },
        rpc: { register: rpcRegister },
    }
    await v2ServerDefinition.setup(host as any)
    const tool = (name: string) => definitions.find((definition) => definition.name === name)
    const requiredTool = (name: string) => {
        const definition = tool(name)
        assert.ok(definition, `${name} must be registered`)
        return definition
    }
    const command = (name = "dcp") =>
        commandDefinitions.find((definition) => definition.name === name)
    const requiredCommand = (name = "dcp") => {
        const definition = command(name)
        assert.ok(definition, `${name} command must be registered`)
        return definition
    }
    const runCommand = async (
        text: string,
        invocation: {
            sessionID?: string
            delivery?: "steer" | "queue"
            files?: unknown[]
            agents?: unknown[]
            skills?: unknown[]
        } = {},
    ) => {
        const definition = requiredCommand("dcp")
        const input = {
            sessionID: invocation.sessionID ?? options.sessionID,
            prompt: {
                text,
                ...(invocation.files === undefined ? {} : { files: invocation.files }),
                ...(invocation.agents === undefined ? {} : { agents: invocation.agents }),
                ...(invocation.skills === undefined ? {} : { skills: invocation.skills }),
            },
            delivery: invocation.delivery ?? "steer",
        }
        await definition.execute(input)
        return input
    }
    let callCounter = 0
    const progress = t.mock.fn(async (_update: Record<string, unknown>) => {})
    const execute = async (
        name: string,
        input: Record<string, unknown> = {},
        identity: {
            sessionID?: string
            messageID?: string
            callID?: string
            agent?: string
        } = {},
    ) => {
        const definition = requiredTool(name)
        callCounter += 1
        const toolContext = {
            sessionID: identity.sessionID ?? options.sessionID,
            messageID: identity.messageID ?? `msg_${name}_${callCounter}`,
            id: identity.callID ?? `call_${name}_${callCounter}`,
            agent: identity.agent ?? "assistant",
            signal: new AbortController().signal,
            progress,
        }
        const result = await definition.execute(input, toolContext)
        assert.equal(typeof result, "object", `${name} must return a host Tool.Result`)
        assert.equal(typeof result?.content, "string", `${name} must return textual content`)
        return name === "read_memo" ? result : result.content
    }
    const readMemo = async (
        input: Record<string, unknown> = {},
        identity: { sessionID?: string; messageID?: string; callID?: string } = {},
    ) =>
        execute("read_memo", input, {
            ...identity,
            messageID: identity.messageID ?? "msg_read_memo",
            callID: identity.callID ?? "call_read_memo",
        })
    const requireGuard = () => {
        const callback = toolHooks.get("execute.before")
        assert.ok(callback, "v2 execute.before guard must be registered")
        return callback
    }
    const guard = async (event: {
        tool: string
        input?: unknown
        sessionID?: string
        messageID?: string
        id?: string
        agent?: string
    }) => {
        const callback = requireGuard()
        callCounter += 1
        return callback({
            tool: event.tool,
            sessionID: event.sessionID ?? options.sessionID,
            messageID: event.messageID ?? `msg_guard_${callCounter}`,
            id: event.id ?? `call_guard_${callCounter}`,
            agent: event.agent ?? "assistant",
            input: event.input ?? {},
        })
    }
    const projectContext = async (request: {
        sessionID?: string
        agent?: string
        model?: { providerID: string; id: string }
        system?: Array<{ type: "text"; text: string; cache?: unknown; metadata?: unknown }>
        messages: Array<{ id?: string; content: readonly unknown[] }>
        options: { stop?: readonly string[] }
    }) => {
        const callback = sessionHooks.get("context")
        assert.ok(callback, "v2 session context hook must be registered")
        request.sessionID ??= options.sessionID
        request.agent ??= options.agentID ?? "assistant"
        request.model ??= { providerID: "test", id: "test" }
        request.system ??= []
        await callback(request)
        return request
    }
    return {
        host,
        definitions,
        hostSkillExecute,
        listSkills,
        tool,
        requiredTool,
        command,
        requiredCommand,
        runCommand,
        commandDefinitions,
        commandTransform,
        prompt,
        synthetic,
        rpcRegister,
        rpcRegistrations,
        toastEvents,
        execute,
        readMemo,
        guard,
        requireGuard,
        async afterTool(event: Record<string, unknown>) {
            const callback = toolHooks.get("execute.after")
            assert.ok(callback, "host skill execute.after must be registered")
            return callback({
                sessionID: options.sessionID,
                messageID: "msg_skill_load",
                id: "call_skill_load",
                agent: "assistant",
                ...event,
            })
        },
        projectContext,
        context,
        get,
        getAgent,
        assertPermission,
        progress,
        hook,
        toolHook,
        transform,
        setContext(messages: V2Message[]) {
            histories.set(options.sessionID, structuredClone(messages))
        },
        setContextFor(sessionID: string, messages: V2Message[]) {
            histories.set(sessionID, structuredClone(messages))
        },
        getContext(sessionID = options.sessionID) {
            return structuredClone(histories.get(sessionID) ?? [])
        },
        appendToolCall(
            messageID: string,
            callID: string,
            name: string,
            input: Record<string, unknown> = {},
            callOptions: {
                sessionID?: string
                status?: "running" | "completed" | "error"
                text?: string
                metadata?: Record<string, unknown>
                created?: number
            } = {},
        ) {
            const sessionID = callOptions.sessionID ?? options.sessionID
            const messages = histories.get(sessionID) ?? []
            messages.push(v2ToolCallMessage(sessionID, messageID, callID, name, input, callOptions))
            histories.set(sessionID, messages)
        },
        setSessionInfo(info: Record<string, unknown>) {
            sessionInfos.set(options.sessionID, structuredClone(info))
        },
        setSessionInfoFor(sessionID: string, info: Record<string, unknown>) {
            sessionInfos.set(sessionID, structuredClone(info))
        },
        setContextError(error: Error | undefined) {
            contextError = error
        },
        setGetError(error: Error | undefined) {
            getError = error
        },
        setAgentRules(rules: V2PermissionRule[]) {
            agentRules = structuredClone(rules)
        },
        setAgentError(error: Error | undefined) {
            agentError = error
        },
        setAssertError(error: Error | undefined) {
            assertError = error
        },
    }
}

test("v2 subagent context observes running executions, persists steering and injects after skills", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.render()
    const file = getSessionFilePath(h.sessionID)
    const persisted = JSON.parse(await readFile(file, "utf8"))
    persisted.protectedSkills = [
        {
            name: "Report",
            callId: "skill-original",
            input: { id: "report" },
            title: "Report",
            output: "Skill instructions",
            metadata: {},
        },
    ]
    await writeFile(file, JSON.stringify(persisted))
    const history = toV2History(h.history)
    for (const [id, call] of [
        ["msg_child_start", "call_start"],
        ["msg_child_steer", "call_steer"],
    ]) {
        history.push({
            id,
            sessionID: h.sessionID,
            type: "assistant",
            time: { created: 1 },
            agent: "build",
            model: { id: "test", providerID: "test" },
            content: [
                {
                    type: "tool",
                    id: call,
                    name: "subagent",
                    time: { created: 1 },
                    state: {
                        status: "completed",
                        input: {
                            description: "Investigate parser",
                            prompt: "Check records",
                            sessionID: "child-running",
                        },
                        content: [{ type: "text", text: "Running" }],
                        metadata: { sessionID: "child-running", status: "running" },
                    },
                },
            ],
        } as any)
    }
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: history,
    })
    const request = {
        sessionID: h.sessionID,
        messages: [
            {
                id: h.history[0]!.info.id,
                role: "user",
                content: [{ type: "text", text: "Continue" }],
            },
        ],
        options: {},
    }
    await v2Harness.projectContext(request)
    const skillIndex = request.messages.findIndex((message) => message.role === "tool")
    assert.ok(skillIndex >= 0)
    assert.match(JSON.stringify(request.messages[skillIndex + 1]), /session: child-running/)
    assert.match(JSON.stringify(request.messages[skillIndex + 1]), /status: running/)
    const entries = JSON.parse(await readFile(file, "utf8")).subagentExecutions
    assert.equal(entries.length, 1)
    assert.equal(entries[0].callingMessageId, "msg_child_start")
    assert.deepEqual(entries[0].steeringMessages, [
        { messageId: "msg_child_steer", callId: "call_steer" },
    ])
    await v2Harness.projectContext(request)
    assert.equal(
        request.messages.filter((message) =>
            JSON.stringify(message).includes("session: child-running"),
        ).length,
        1,
    )
})

test("v1 subagent context persists delivered foreground reports without child refresh", async (t) => {
    const h = await createHousekeepingHarness(t)
    h.config.experimental.allowSubAgents = true
    const history = structuredClone(h.history)
    history.push({
        info: {
            ...history.find((message) => message.info.role === "assistant")!.info,
            id: "msg_task_result",
        },
        parts: [
            {
                id: "part_task",
                messageID: "msg_task_result",
                sessionID: h.sessionID,
                type: "tool",
                callID: "call_task",
                tool: "task",
                state: {
                    status: "completed",
                    input: { description: "Investigate parser", prompt: "Check records" },
                    title: "Investigate parser",
                    metadata: { sessionId: "child-completed" },
                    output: '<task id="child-completed" state="completed">\n<task_result>DELIVERED_FIRST</task_result>\n</task>',
                    time: { start: 1, end: 2 },
                },
            },
        ],
    } as any)
    h.setHistory(history)
    await h.render()
    const persisted = JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf8"))
    assert.equal(persisted.subagentExecutions.length, 1)
    assert.equal(persisted.subagentExecutions[0].report, "DELIVERED_FIRST")
    assert.equal(persisted.subagentExecutions[0].terminationMessageId, "msg_task_result")
    for (const call of h.client.session.messages.mock.calls)
        assert.deepEqual(call.arguments[0], { path: { id: h.sessionID } })
})

test("v2 protected skill context inserts paired records after memo without changing host arguments", async (t) => {
    const h = await createHousekeepingHarness(t)
    await seedCommittedMemo(h, { action: "append", textItems: ["Retain the constraint."] })
    const file = getSessionFilePath(h.sessionID)
    const persisted = JSON.parse(await readFile(file, "utf8"))
    const record = {
        name: "Report",
        callId: "call_original",
        input: { id: "report", force: true },
        title: "Report",
        output: "Use concrete evidence.",
        metadata: { name: "Report" },
    }
    persisted.protectedSkills = [record]
    await writeFile(file, JSON.stringify(persisted))
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    const source = [
        { id: h.history[0]!.info.id, role: "user", content: [{ type: "text", text: "Continue" }] },
    ]
    const original = structuredClone(source)
    const request = { sessionID: h.sessionID, messages: source, options: {} }
    await v2Harness.projectContext(request)
    assert.equal(request.messages[0]!.id, "msg_dcp_memo")
    const callMessage = request.messages[1] as any
    const resultMessage = request.messages[2] as any
    assert.equal(callMessage.role, "assistant")
    assert.equal(callMessage.content[0].type, "tool-call")
    assert.equal(callMessage.content[0].name, "skill")
    assert.deepEqual(callMessage.content[0].input, record.input)
    assert.equal(resultMessage.role, "tool")
    assert.equal(resultMessage.content[0].id, callMessage.content[0].id)
    assert.deepEqual(resultMessage.content[0].result, { type: "text", value: record.output })
    assert.deepEqual(source, original)
    const pair = structuredClone(request.messages.slice(1, 3))
    await v2Harness.projectContext(request)
    assert.deepEqual(request.messages.slice(1, 3), pair)
    assert.equal(request.messages.filter((message) => message.role === "tool").length, 1)
})

test("v2 protected skill context excludes loaded-only records and requires a user", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.render()
    const file = getSessionFilePath(h.sessionID)
    const persisted = JSON.parse(await readFile(file, "utf8"))
    const record = {
        name: "Report",
        callId: "call_original",
        input: { id: "report" },
        title: "Report",
        output: "Use concrete evidence.",
        metadata: {},
    }
    persisted.loadedSkills = [record]
    await writeFile(file, JSON.stringify(persisted))
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    const request = {
        sessionID: h.sessionID,
        messages: [{ role: "user", content: [{ type: "text", text: "Continue" }] }],
        options: {},
    }
    await v2Harness.projectContext(request)
    assert.doesNotMatch(JSON.stringify(request.messages), /Use concrete evidence/)
    persisted.protectedSkills = [record]
    await writeFile(file, JSON.stringify(persisted))
    const restored = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    const noUser = {
        sessionID: h.sessionID,
        messages: [{ role: "assistant", content: [{ type: "text", text: "Thinking" }] }],
        options: {},
    }
    await restored.projectContext(noUser)
    assert.doesNotMatch(JSON.stringify(noUser.messages), /Use concrete evidence/)
})

test("v2 skill reload connects duplicate and force policy without replacing the host executor", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.render()
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        skills: [{ id: "report", name: "Report" }],
    })
    const definition = v2Harness.requiredTool("skill")
    assert.deepEqual(definition.input.required, ["id"])
    assert.equal(definition.input.properties.id.type, "string")
    assert.equal(definition.input.properties.force.type, "boolean")
    assert.equal(definition.execute, v2Harness.hostSkillExecute)
    const input = { id: "report" }
    await v2Harness.guard({ tool: "skill", input })
    await v2Harness.afterTool({
        tool: "skill",
        input,
        status: "completed",
        result: {
            content: "Report body",
            metadata: { name: "Report", directory: "/skills/report" },
        },
    })
    await assert.rejects(
        v2Harness.guard({ tool: "skill", input }),
        /Skill "Report" is already loaded.*force=true/,
    )
    assert.equal(
        JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf8")).loadedSkills.length,
        1,
    )
    await v2Harness.guard({ tool: "skill", input: { id: "report", force: true } })
    assert.deepEqual(
        JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf8")).loadedSkills,
        [],
    )
    await v2Harness.afterTool({
        tool: "skill",
        input: { id: "report", force: true },
        status: "error",
        error: new Error("Reload failed"),
    })
    assert.deepEqual(
        JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf8")).loadedSkills,
        [],
    )
    assert.deepEqual(v2Harness.listSkills.mock.calls[0]!.arguments, [
        { location: { directory: h.root } },
    ])
    assert.deepEqual(input, { id: "report" })
})

test("v2 skill reload leaves unknown ids to the host and propagates inventory failures", async (t) => {
    const h = await createHousekeepingHarness(t)
    const v2Harness = await createV2Harness(t, { root: h.root, sessionID: h.sessionID, skills: [] })
    await v2Harness.guard({ tool: "skill", input: { id: "missing" } })
    assert.equal(v2Harness.listSkills.mock.callCount(), 1)
    const broken = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        skills: [],
        skillListError: new Error("Skill inventory unavailable"),
    })
    await assert.rejects(
        broken.guard({ tool: "skill", input: { id: "report" } }),
        /Skill inventory unavailable/,
    )
})

for (const content of [
    "Write the final report with concrete evidence.",
    [{ type: "text", text: "Write the final report with concrete evidence." }],
    [
        { type: "text", text: "Write the final report" },
        { type: "image", data: "not skill instructions", mimeType: "image/png" },
        { type: "text", text: "with concrete evidence." },
    ],
]) {
    test(`v2 skill load records ${typeof content === "string" ? "string" : `${content.length}-block`} host results and retains host arguments for unload`, async (t) => {
        const h = await createHousekeepingHarness(t)
        await h.render()
        const v2Harness = await createV2Harness(t, {
            root: h.root,
            sessionID: h.sessionID,
            contextMessages: toV2History(h.history),
        })
        const input = { id: "report" }
        const result = {
            content,
            output: {
                directory: "/skills/report",
                content: "Write the final report with concrete evidence.",
            },
            metadata: { name: "Report", directory: "/skills/report" },
        }
        const original = structuredClone({ input, result })
        await v2Harness.afterTool({ tool: "skill", input, status: "completed", result })
        const persisted = JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf8"))
        assert.deepEqual(persisted.loadedSkills, [
            {
                name: "Report",
                callId: "call_skill_load",
                input: { id: "report" },
                title: "Report",
                output:
                    Array.isArray(content) && content.length > 1
                        ? "Write the final report\nwith concrete evidence."
                        : "Write the final report with concrete evidence.",
                metadata: result.metadata,
            },
        ])
        assert.deepEqual({ input, result }, original)
        assert.equal(
            await v2Harness.execute("unload_skill", { name: "Report" }),
            'Unloaded skill "Report".',
        )
        assert.deepEqual(
            JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf8")).loadedSkills,
            [],
        )
    })
}

test("v2 skill load ignores failed and unrelated events and rejects malformed successful results", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.render()
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    await v2Harness.afterTool({
        tool: "skill",
        input: { id: "report" },
        status: "error",
        error: new Error("Load failed"),
    })
    await v2Harness.afterTool({
        tool: "read",
        input: {},
        status: "completed",
        result: { content: "Other output" },
    })
    assert.equal(v2Harness.get.mock.callCount(), 0)
    assert.equal(v2Harness.context.mock.callCount(), 0)
    await assert.rejects(
        v2Harness.afterTool({
            tool: "skill",
            input: { id: "report" },
            status: "completed",
            result: { content: "Body without a skill name", metadata: {} },
        }),
        /skill name.*non-empty string/,
    )
    assert.deepEqual(
        JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf8")).loadedSkills,
        [],
    )
})

test("v2 skill load rejects malformed content without persisting a skill", async (t) => {
    const h = await createHousekeepingHarness(t)
    await h.render()
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    for (const content of [
        undefined,
        { text: "Not a content block array" },
        [{ type: "text", text: 42 }],
    ]) {
        await assert.rejects(
            v2Harness.afterTool({
                tool: "skill",
                input: { id: "report" },
                status: "completed",
                result: { content, metadata: { name: "Report" } },
            }),
            /Invalid native skill result/,
        )
    }
    assert.deepEqual(
        JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf8")).loadedSkills,
        [],
    )
})

test("v2 unload_skill connects shared loaded-skill persistence", async (t) => {
    const sessionID = `ses_unload_wiring_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await h.render()
    await createSkillExecuteAfterHandler(h.ctx)(
        {
            tool: "skill",
            sessionID: h.sessionID,
            callID: "call_load_parser",
            args: { name: "parser" },
        },
        { title: "Parser skill", output: "Check empty records.", metadata: {} },
    )
    const before = JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf8"))
    assert.equal(before.loadedSkills[0].name, "parser")
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    const definition = v2Harness.requiredTool("unload_skill")
    assert.equal(definition.options.codemode, false)
    assert.deepEqual(definition.input.required, ["name"])
    assert.equal(definition.input.properties.name.type, "string")
    assert.equal(definition.input.additionalProperties, false)
    await assert.rejects(v2Harness.execute("unload_skill", { name: "" }), /non-empty string/)
    assert.equal(
        await v2Harness.execute("unload_skill", { name: "parser" }),
        'Unloaded skill "parser".',
    )
    const after = JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf8"))
    assert.deepEqual(after.loadedSkills, [])
    assert.deepEqual(after.protectedSkills, before.protectedSkills)
    await assert.rejects(v2Harness.execute("unload_skill", { name: "parser" }), /not loaded/)
    assert.deepEqual(
        JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf8")).loadedSkills,
        [],
    )
})

test("v2 unload_skill checks v2 permission before session reads", async (t) => {
    const h = await createHousekeepingHarness(t)
    const v2Harness = await createV2Harness(t, { root: h.root, sessionID: h.sessionID })
    v2Harness.requiredTool("unload_skill")
    v2Harness.setAssertError(new Error("Unload permission rejected"))
    await assert.rejects(
        v2Harness.execute(
            "unload_skill",
            { name: "parser" },
            {
                messageID: "msg_unload_denied",
                callID: "call_unload_denied",
            },
        ),
        /Unload permission rejected/,
    )
    assert.equal(v2Harness.get.mock.callCount(), 0)
    assert.equal(v2Harness.context.mock.callCount(), 0)
    assert.equal(v2Harness.assertPermission.mock.calls[0]!.arguments[0].action, "unload_skill")
    assert.deepEqual(v2Harness.assertPermission.mock.calls[0]!.arguments[0].source, {
        type: "tool",
        messageID: "msg_unload_denied",
        id: "call_unload_denied",
    })
})

function v2UserWithSkills(
    messageID: string,
    text: string,
    skills: Array<{ id: string; name?: string; text?: string }>,
    created = 10,
): V2Message {
    return { id: messageID, type: "user", text, skills, time: { created } }
}

test("v2 prepared attachments load a skill with its identity and expose the duplicate guard", async (t) => {
    const h = await createHousekeepingHarness(t)
    const body =
        '<skill_content name="report">\nWrite the report with concrete evidence.\n</skill_content>'
    const contextMessages = [
        v2UserWithSkills("msg_attachment_report", "Use the report skill.", [
            { id: "report", name: "Report", text: body },
        ]),
    ]
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        skills: [{ id: "report", name: "Report" }],
    })
    // Tool refresh must see the attachment even before a context hook runs.
    await assert.rejects(
        v2Harness.guard({ tool: "skill", input: { id: "report" } }),
        /Skill "Report" is already loaded.*force=true/,
    )
    await v2Harness.projectContext({
        sessionID: h.sessionID,
        messages: [
            {
                id: "msg_attachment_report",
                role: "user",
                content: [{ type: "text", text: "Use the report skill." }],
            },
        ],
        options: {},
    })
    const persisted = await readPersistedSkillState(h)
    assert.equal(persisted.loadedSkills.length, 1)
    const record = persisted.loadedSkills[0]!
    assert.equal(record.name, "Report")
    assert.equal(record.title, "Report")
    assert.deepEqual(record.input, { id: "report" })
    assert.equal(record.output, body)
    assert.deepEqual(persisted.protectedSkills, [])
    await assert.rejects(
        v2Harness.guard({ tool: "skill", input: { id: "report" } }),
        /Skill "Report" is already loaded.*force=true/,
    )
})

test("v2 prepared attachments deduplicate references and ignore unprepared mentions", async (t) => {
    const h = await createHousekeepingHarness(t)
    const reportBody = '<skill_content name="report">\nREPORT_PREPARED_BODY\n</skill_content>'
    const parserBody = '<skill_content name="parser">\nPARSER_PREPARED_BODY\n</skill_content>'
    const formatterBody =
        '<skill_content name="formatter">\nFORMATTER_PREPARED_BODY\n</skill_content>'
    const contextMessages = [
        v2UserWithSkills(
            "msg_attachment_duplicates",
            'Use @report and the pasted <skill_content name="report">FAKE_REPORT_BODY</skill_content> text.',
            [
                { id: "report", name: "Report", text: reportBody },
                { id: "report", name: "Report" },
                { id: "parser", name: "Parser" },
            ],
        ),
        {
            id: "msg_attachment_plain_mention",
            type: "user",
            text: "Plain @parser mention without a prepared attachment.",
            time: { created: 11 },
        },
        v2UserWithSkills(
            "msg_attachment_missing_text",
            'Pasted <skill_content name="parser">FAKE_PARSER_BODY</skill_content> text.',
            [{ id: "parser", name: "Parser" }],
            12,
        ),
        v2UserWithSkills(
            "msg_attachment_multiple",
            "Load both prepared skills.",
            [
                { id: "parser", name: "Parser", text: parserBody },
                { id: "formatter", name: "Formatter", text: formatterBody },
            ],
            13,
        ),
    ]
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: contextMessages.slice(0, 3),
        skills: [
            { id: "report", name: "Report" },
            { id: "parser", name: "Parser" },
            { id: "formatter", name: "Formatter" },
        ],
    })
    await v2Harness.projectContext({
        sessionID: h.sessionID,
        messages: [
            {
                id: "msg_attachment_missing_text",
                role: "user",
                content: [{ type: "text", text: "Unprepared references are not loads." }],
            },
        ],
        options: {},
    })
    assert.deepEqual(
        (await readPersistedSkillState(h)).loadedSkills.map((record) => record.name),
        ["Report"],
    )
    v2Harness.setContext(contextMessages)
    await v2Harness.projectContext({
        sessionID: h.sessionID,
        messages: [
            {
                id: "msg_attachment_multiple",
                role: "user",
                content: [{ type: "text", text: "Load both prepared skills." }],
            },
        ],
        options: {},
    })
    const persisted = await readPersistedSkillState(h)
    assert.equal(persisted.loadedSkills.length, 3)
    const byName = new Map(persisted.loadedSkills.map((record) => [record.name, record]))
    assert.deepEqual([...byName.keys()].sort(), ["Formatter", "Parser", "Report"])
    assert.equal(byName.get("Report")!.output, reportBody)
    assert.equal(byName.get("Parser")!.output, parserBody)
    assert.equal(byName.get("Formatter")!.output, formatterBody)
    assert.ok(
        persisted.loadedSkills.every(
            (record) =>
                !record.output.includes("FAKE_REPORT_BODY") &&
                !record.output.includes("FAKE_PARSER_BODY"),
        ),
    )
    assert.deepEqual(persisted.protectedSkills, [])
})

test("v2 repeated context projection preserves a force reload and does not restore an unloaded attachment", async (t) => {
    const h = await createHousekeepingHarness(t)
    const originalBody = '<skill_content name="report">\nORIGINAL_REPORT_BODY\n</skill_content>'
    const reloadedBody = '<skill_content name="report">\nRELOADED_REPORT_BODY\n</skill_content>'
    const contextMessages = [
        v2UserWithSkills("msg_attachment_repeat", "Use the report skill.", [
            { id: "report", name: "Report", text: originalBody },
        ]),
    ]
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        skills: [{ id: "report", name: "Report" }],
    })
    const project = () =>
        v2Harness.projectContext({
            sessionID: h.sessionID,
            messages: [
                {
                    id: "msg_attachment_repeat",
                    role: "user",
                    content: [{ type: "text", text: "Use the report skill." }],
                },
            ],
            options: {},
        })
    await project()
    assert.equal((await readPersistedSkillState(h)).loadedSkills[0]?.output, originalBody)
    await v2Harness.guard({ tool: "skill", input: { id: "report", force: true } })
    await v2Harness.afterTool({
        tool: "skill",
        input: { id: "report", force: true },
        status: "completed",
        result: { content: reloadedBody, metadata: { name: "Report" } },
    })
    assert.equal((await readPersistedSkillState(h)).loadedSkills[0]?.output, reloadedBody)
    await project()
    assert.equal((await readPersistedSkillState(h)).loadedSkills[0]?.output, reloadedBody)
    await v2Harness.execute("unload_skill", { name: "Report" })
    assert.deepEqual((await readPersistedSkillState(h)).loadedSkills, [])
    await project()
    assert.deepEqual((await readPersistedSkillState(h)).loadedSkills, [])
})

test("v2 restart preserves an attachment unload until a new attachment message arrives", async (t) => {
    const h = await createHousekeepingHarness(t)
    const firstBody = '<skill_content name="report">\nFIRST_REPORT_BODY\n</skill_content>'
    const secondBody = '<skill_content name="report">\nSECOND_REPORT_BODY\n</skill_content>'
    const contextMessages = [
        v2UserWithSkills("msg_attachment_first", "Use the report skill.", [
            { id: "report", name: "Report", text: firstBody },
        ]),
    ]
    const request = () => ({
        sessionID: h.sessionID,
        messages: [
            {
                id: "msg_attachment_first",
                role: "user" as const,
                content: [{ type: "text" as const, text: "Use the report skill." }],
            },
        ],
        options: {},
    })
    const first = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        skills: [{ id: "report", name: "Report" }],
    })
    await first.projectContext(request())
    assert.equal((await readPersistedSkillState(h)).loadedSkills[0]?.output, firstBody)
    await first.execute("unload_skill", { name: "Report" })
    assert.deepEqual((await readPersistedSkillState(h)).loadedSkills, [])
    const restarted = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        skills: [{ id: "report", name: "Report" }],
    })
    await restarted.projectContext(request())
    assert.deepEqual((await readPersistedSkillState(h)).loadedSkills, [])
    restarted.setContext([
        ...contextMessages,
        v2UserWithSkills(
            "msg_attachment_second",
            "Use the report skill again.",
            [{ id: "report", name: "Report", text: secondBody }],
            20,
        ),
    ])
    await restarted.projectContext({
        sessionID: h.sessionID,
        messages: [
            {
                id: "msg_attachment_second",
                role: "user",
                content: [{ type: "text", text: "Use the report skill again." }],
            },
        ],
        options: {},
    })
    const loaded = (await readPersistedSkillState(h)).loadedSkills
    assert.equal(loaded.length, 1)
    assert.equal(loaded[0]!.output, secondBody)
})

test("v2 housekeeping leave protects prepared attachment output after its source is compressed", async (t) => {
    const h = await createHousekeepingHarness(t)
    const sourceID = h.history[0]!.info.id
    const body =
        '<skill_content name="report">\nPROTECTED_REPORT_BODY with the full instructions.\n</skill_content>'
    const entry = { messageID: "msg_attachment_leave_entry", callID: "call_attachment_leave_entry" }
    const compressCall = {
        messageID: "msg_attachment_leave_compress",
        callID: "call_attachment_leave_compress",
    }
    const leave = { messageID: "msg_attachment_leave_leave", callID: "call_attachment_leave_leave" }
    const contextMessages = [
        v2UserWithSkills(sourceID, "Use the report skill.", [
            { id: "report", name: "Report", text: body },
        ]),
        {
            id: "msg_attachment_assistant",
            type: "assistant",
            agent: "assistant",
            model: { providerID: "test", id: "test" },
            content: [{ type: "text", text: "The report skill is available." }],
            time: { created: 11 },
        },
        v2ToolCallMessage(
            h.sessionID,
            entry.messageID,
            entry.callID,
            "enter_housekeeping",
            {},
            {
                status: "running",
                created: 20,
            },
        ),
    ]
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        skills: [{ id: "report", name: "Report" }],
        compressMode: "range",
    })
    await v2Harness.projectContext({
        sessionID: h.sessionID,
        messages: [
            {
                id: sourceID,
                role: "user",
                content: [{ type: "text", text: "Use the report skill." }],
            },
        ],
        options: {},
    })
    assert.equal((await readPersistedSkillState(h)).loadedSkills[0]?.output, body)
    await v2Harness.execute("enter_housekeeping", {}, entry)
    const compressInput = {
        topic: "Attachment source",
        content: [{ startId: "m0001", endId: "m0001", summary: "Compressed attachment source." }],
    }
    v2Harness.appendToolCall(
        compressCall.messageID,
        compressCall.callID,
        "compress",
        compressInput,
        { status: "running" },
    )
    await v2Harness.execute("compress", compressInput, compressCall)
    await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    const persisted = await readPersistedSkillState(h)
    assert.deepEqual(
        persisted.protectedSkills.map((record) => record.name),
        ["Report"],
    )
    assert.equal(persisted.protectedSkills[0]!.output, body)
    const request = {
        sessionID: h.sessionID,
        messages: [
            {
                id: sourceID,
                role: "user",
                content: [{ type: "text", text: "Use the report skill." }],
            },
        ],
        options: {},
    }
    await v2Harness.projectContext(request)
    const serialized = JSON.stringify(request.messages)
    assert.match(serialized, /PROTECTED_REPORT_BODY with the full instructions\./)
    assert.doesNotMatch(serialized, /Use the report skill\./)
})

for (const mode of ["message", "range"] as const) {
    test(`v2 compress wires ${mode} mode to staged DCP blocks`, async (t) => {
        const sessionID = `ses_compress_wiring_${randomUUID()}`
        const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
        const v2Harness = await createV2Harness(t, {
            root: h.root,
            sessionID: h.sessionID,
            contextMessages: toV2History(h.history),
            compressMode: mode,
        })
        const definition = v2Harness.requiredTool("compress")
        assert.equal(v2Harness.definitions.filter((entry) => entry.name === "compress").length, 1)
        assert.equal(definition.options.codemode, false)
        assert.deepEqual([...definition.input.required].sort(), ["content", "topic"])
        const item = definition.input.properties.content.items
        assert.deepEqual(
            [...item.required].sort(),
            mode === "message"
                ? ["messageId", "summary", "topic"]
                : ["endId", "startId", "summary"],
        )
        v2Harness.appendToolCall(
            "msg_wiring_enter",
            "call_wiring_enter",
            "enter_housekeeping",
            {},
            { status: "running" },
        )
        await v2Harness.execute(
            "enter_housekeeping",
            {},
            { messageID: "msg_wiring_enter", callID: "call_wiring_enter" },
        )
        const input = {
            topic: "Parser investigation",
            content:
                mode === "message"
                    ? [
                          {
                              messageId: "m0002",
                              topic: "Parser finding",
                              summary: "The parser accepts empty records.",
                          },
                      ]
                    : [
                          {
                              startId: "m0001",
                              endId: "m0002",
                              summary: "The parser accepts empty records.",
                          },
                      ],
        }
        v2Harness.appendToolCall("msg_wiring_compress", "call_wiring_compress", "compress", input, {
            status: "running",
        })
        const result = await v2Harness.execute("compress", input, {
            messageID: "msg_wiring_compress",
            callID: "call_wiring_compress",
        })
        assert.match(result, /Staged/)
        const persisted = JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf8"))
        const { entry, staging } = await loadActiveHousekeeping(h.sessionID)
        const blocks = [...(await readStagedBlocks(entry, staging)).values()]
        assert.equal(blocks.length, 1)
        assert.deepEqual(
            blocks[0]!.block.effectiveMessageIds,
            mode === "message" ? ["msg_source_2"] : ["msg_source_1", "msg_source_2"],
        )
        assert.match(JSON.stringify(blocks[0]!.block), /The parser accepts empty records\./)
        assert.equal(blocks[0]!.block.compressMessageId, "msg_wiring_compress")
        assert.equal(blocks[0]!.block.compressCallId, "call_wiring_compress")
        assert.equal(staging.operations.at(-1)?.callId, "call_wiring_compress")
        assert.ok(
            v2Harness.progress.mock.calls.some(
                (call) => typeof call.arguments[0]?.title === "string",
            ),
        )
        assert.equal(Object.keys(persisted.prune.messages.blocksById).length, 0)
    })
}

test("v2 compress checks v2 permission before session reads", async (t) => {
    const h = await createHousekeepingHarness(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        compressMode: "range",
        assertError: new Error("compression denied"),
    })
    v2Harness.requiredTool("compress")
    await assert.rejects(
        v2Harness.execute(
            "compress",
            {},
            {
                messageID: "msg_compress_denied",
                callID: "call_compress_denied",
            },
        ),
        /compression denied/,
    )
    assert.equal(v2Harness.context.mock.callCount(), 0)
    assert.equal(v2Harness.get.mock.callCount(), 0)
    assert.deepEqual(v2Harness.assertPermission.mock.calls[0]?.arguments, [
        {
            sessionID: h.sessionID,
            agent: "assistant",
            action: "compress",
            resources: ["*"],
            source: { type: "tool", messageID: "msg_compress_denied", id: "call_compress_denied" },
        },
    ])
})

async function seedCommittedMemo(
    h: Awaited<ReturnType<typeof createHousekeepingHarness>>,
    edit: Record<string, unknown>,
): Promise<void> {
    const suffix = nextV2FixtureSuffix()
    await h.run(
        "enter_housekeeping",
        {},
        { messageID: `msg_enter_${suffix}`, callID: `call_enter_${suffix}` },
    )
    await h.run("edit_memo", edit, {
        messageID: `msg_edit_${suffix}`,
        callID: `call_edit_${suffix}`,
    })
    await h.run(
        "leave_housekeeping",
        { force: true },
        { messageID: `msg_leave_${suffix}`, callID: `call_leave_${suffix}` },
    )
    addOrdinaryWorkAfterLeave(h, `leave-work-${suffix}`)
}

async function seedCompressedMemoFixture(
    h: Awaited<ReturnType<typeof createHousekeepingHarness>>,
): Promise<V2Message[]> {
    const committed = nextV2FixtureSuffix()
    await h.run(
        "enter_housekeeping",
        {},
        { messageID: `msg_enter_${committed}`, callID: `call_enter_${committed}` },
    )
    await h.run(
        "compress",
        {
            topic: "Parser",
            content: [{ startId: "m0001", endId: "m0002", summary: "Parser findings." }],
        },
        { messageID: `msg_compress_${committed}`, callID: `call_compress_${committed}` },
    )
    await h.run(
        "edit_memo",
        { action: "append", textItems: ["Committed memo."] },
        { messageID: `msg_edit_${committed}`, callID: `call_edit_${committed}` },
    )
    await h.run(
        "leave_housekeeping",
        {},
        { messageID: `msg_leave_${committed}`, callID: `call_leave_${committed}` },
    )
    addOrdinaryWorkAfterLeave(h, `committed-leave-work-${committed}`)
    const staged = nextV2FixtureSuffix()
    await h.run(
        "enter_housekeeping",
        {},
        { messageID: `msg_enter_${staged}`, callID: `call_enter_${staged}` },
    )
    await h.run(
        "edit_memo",
        { action: "append", textItems: ["Staged memo."] },
        { messageID: `msg_edit_${staged}`, callID: `call_edit_${staged}` },
    )
    return toV2History(h.history)
}

async function seedVersionedSummaryFixture(
    h: Awaited<ReturnType<typeof createHousekeepingHarness>>,
    options: {
        original?: string
        committedRewrites?: string[]
        stagedRewrite?: string
        stagedAppend?: string
    } = {},
): Promise<V2Message[]> {
    const suffix = nextV2FixtureSuffix()
    await h.run(
        "enter_housekeeping",
        {},
        { messageID: `msg_versions_enter_${suffix}`, callID: `call_versions_enter_${suffix}` },
    )
    await h.run(
        "compress",
        {
            topic: "Parser",
            content: [
                {
                    startId: "m0001",
                    endId: "m0002",
                    summary: options.original ?? "Original parser findings.",
                },
            ],
        },
        {
            messageID: `msg_versions_compress_${suffix}`,
            callID: `call_versions_compress_${suffix}`,
        },
    )
    for (const [index, rewrite] of (options.committedRewrites ?? []).entries()) {
        await h.run(
            "rewrite_summary",
            { blockId: 1, summary: rewrite },
            {
                messageID: `msg_versions_rewrite_${suffix}_${index}`,
                callID: `call_versions_rewrite_${suffix}_${index}`,
            },
        )
    }
    await h.run(
        "leave_housekeeping",
        { force: true },
        {
            messageID: `msg_versions_leave_${suffix}`,
            callID: `call_versions_leave_${suffix}`,
        },
    )
    addOrdinaryWorkAfterLeave(h, `versions-leave-work-${suffix}`)
    if (options.stagedRewrite !== undefined || options.stagedAppend !== undefined) {
        await h.run(
            "enter_housekeeping",
            {},
            {
                messageID: `msg_versions_stage_enter_${suffix}`,
                callID: `call_versions_stage_enter_${suffix}`,
            },
        )
        if (options.stagedRewrite !== undefined) {
            await h.run(
                "rewrite_summary",
                { blockId: 1, summary: options.stagedRewrite },
                {
                    messageID: `msg_versions_stage_rewrite_${suffix}`,
                    callID: `call_versions_stage_rewrite_${suffix}`,
                },
            )
        }
        if (options.stagedAppend !== undefined) {
            await h.run(
                "append_summary",
                { blockId: 1, text: options.stagedAppend },
                {
                    messageID: `msg_versions_stage_append_${suffix}`,
                    callID: `call_versions_stage_append_${suffix}`,
                },
            )
        }
    }
    return toV2History(h.history)
}

for (const [variant, result] of [
    ["text", { type: "text", value: "Read output" }],
    ["error", { type: "error", value: "Read failed: file not found" }],
    ["empty error", { type: "error", value: "" }],
    [
        "content",
        {
            type: "content",
            value: [
                { type: "text", text: "Read output" },
                { type: "file", uri: "file:///preview.png", mime: "image/png" },
            ],
        },
    ],
] as const) {
    test(`v2 message references allocate only selected sources and annotate split ${variant} results`, async (t) => {
        const sessionID = `ses_refs_${randomUUID()}`
        const h = await createHousekeepingHarness(t, {
            messages: v2FixtureMessages(`ses_fixture_${randomUUID()}`),
        })
        const v2Harness = await createV2Harness(t, {
            root: h.root,
            sessionID,
            contextMessages: toV2History(v2FixtureMessages(sessionID)),
        })
        const source = [
            {
                id: "msg_source_3",
                role: "user",
                content: [{ type: "text", text: "Selected user" }],
            },
            {
                id: "msg_source_4",
                role: "assistant",
                content: [
                    { type: "tool-call", id: "call_refs", name: "read", input: { path: "file" } },
                ],
            },
            {
                role: "tool",
                content: [
                    {
                        type: "tool-result",
                        id: "call_refs",
                        result,
                    },
                ],
            },
        ]
        const before = structuredClone(source)
        const request = { sessionID, messages: source, options: {} }
        await v2Harness.projectContext(request)
        assert.match(JSON.stringify(request.messages[0]), /m0001/)
        assert.match(JSON.stringify(request.messages[2]), /m0002/)
        const tag = formatMessageIdTag("m0002")
        assert.deepEqual(request.messages[2].content[0], {
            ...before[2].content[0],
            result: {
                ...result,
                value:
                    result.type === "content"
                        ? [{ type: "text", text: "Read output" + tag }, result.value[1]]
                        : result.value + tag,
            },
        })
        assert.deepEqual(request.messages[1], source[1])
        assert.deepEqual(source, before)
        assert.deepEqual(v2Harness.getContext(), toV2History(v2FixtureMessages(sessionID)))
        const persisted = JSON.parse(await readFile(getSessionFilePath(sessionID), "utf-8"))
        assert.doesNotMatch(JSON.stringify(persisted.messageIds), /msg_source_1|msg_source_2/)
        assert.match(JSON.stringify(persisted.messageIds), /msg_source_3/)
        const replay = { sessionID, messages: structuredClone(source), options: {} }
        await v2Harness.projectContext(replay)
        assert.deepEqual(replay.messages, request.messages)
        await v2Harness.projectContext(replay)
        assert.equal(JSON.stringify(replay.messages[2]).match(/m0002/g)?.length, 1)
        assert.deepEqual(source, before)
    })
}

for (const maxToolOutputChars of [0, 1000]) {
    test(`v2 context applies the textual tool output limit ${maxToolOutputChars} without changing history or files`, async (t) => {
        const h = await createHousekeepingHarness(t)
        const output = "HEAD\n" + "middle\n".repeat(400) + "TAIL"
        const file = { type: "file", uri: "file:///preview.png", mime: "image/png" }
        const cases = [
            { id: "long", result: { type: "text", value: output } },
            { id: "short", result: { type: "text", value: "short" } },
            { id: "boundary", result: { type: "text", value: "x".repeat(1000) } },
            {
                id: "content",
                result: {
                    type: "content",
                    value: [
                        { type: "text", text: output.slice(0, 800) },
                        file,
                        ...[800, 1600, 2400].map((start) => ({
                            type: "text",
                            text: output.slice(start, start + 800),
                        })),
                    ],
                },
            },
            { id: "error", result: { type: "error", value: output } },
            { id: "structured", result: { type: "text", value: { data: output } } },
            { id: "file", result: { type: "content", value: [file] } },
            {
                id: "entry",
                name: "enter_housekeeping",
                result: { type: "text", value: output },
            },
            {
                id: "receipt",
                name: "leave_housekeeping",
                result: { type: "text", value: output },
            },
            {
                id: "title",
                title: "Housekeeping receipt",
                result: { type: "text", value: output },
            },
        ]
        const history = [
            ...toV2History(h.history),
            ...cases.map(({ id, name, title }) =>
                v2ToolCallMessage(
                    h.sessionID,
                    `msg_limit_${id}`,
                    `call_limit_${id}`,
                    name ?? "read",
                    {},
                    {
                        text: output,
                        metadata: title ? { title } : {},
                        status: id === "error" ? "error" : "completed",
                    },
                ),
            ),
        ]
        const v2Harness = await createV2Harness(t, {
            root: h.root,
            sessionID: h.sessionID,
            contextMessages: history,
            compressPermission: "deny",
            maxToolOutputChars,
        })
        const messages = [
            {
                id: h.history[0]!.info.id,
                role: "user",
                content: [{ type: "text", text: "Read files" }],
            },
            ...cases.flatMap(({ id, name, result }) => [
                {
                    id: `msg_limit_${id}`,
                    role: "assistant",
                    content: [
                        {
                            type: "tool-call",
                            id: `call_limit_${id}`,
                            name: name ?? "read",
                            input: {},
                        },
                    ],
                },
                {
                    role: "tool",
                    content: [
                        { type: "tool-result", id: `call_limit_${id}`, name: "read", result },
                    ],
                },
            ]),
        ]
        const before = structuredClone(messages)
        const request = { messages, options: {} }
        await v2Harness.projectContext(request)
        for (const [index, { id, result }] of cases.entries()) {
            const projected = request.messages[2 + index * 2]!.content[0] as any
            assert.equal(projected.id, `call_limit_${id}`)
            assert.equal(projected.result.type, result.type)
            if (maxToolOutputChars > 0 && (id === "long" || id === "content")) {
                const text =
                    id === "long"
                        ? projected.result.value
                        : projected.result.value
                              .filter((part: any) => part.type === "text")
                              .map((part: any) => part.text)
                              .join("")
                assert.match(text, /^\[Tool output truncated:/)
                assert.ok(text.includes(output.slice(0, 500)))
                assert.ok(text.endsWith(output.slice(-500)))
                assert.ok(text.length < output.length)
                if (id === "content")
                    assert.deepEqual(
                        projected.result.value.filter((part: any) => part.type === "file"),
                        [file],
                    )
            } else {
                assert.deepEqual(projected.result, result)
            }
        }
        assert.deepEqual(messages, before)
        assert.deepEqual(v2Harness.getContext(), history)
    })
}

test("v2 message references leave unpaired and nontext error results unchanged", async (t) => {
    const sessionID = `ses_refs_error_boundary_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID,
        contextMessages: toV2History(h.history),
    })
    const source = [
        {
            id: "msg_source_4",
            role: "assistant",
            content: [{ type: "tool-call", id: "call_structured", name: "read", input: {} }],
        },
        {
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    id: "call_structured",
                    result: { type: "error", value: { message: "Read failed", code: "ENOENT" } },
                },
                {
                    type: "tool-result",
                    id: "call_missing",
                    result: { type: "error", value: "No uniquely matched source" },
                },
            ],
        },
    ]
    const before = structuredClone(source)
    const request = { sessionID, messages: source, options: {} }
    await v2Harness.projectContext(request)
    assert.deepEqual(request.messages, before)
    assert.deepEqual(source, before)
})

for (const compressMode of ["message", "range"] as const) {
    test(`v2 message priorities connect shared policy in ${compressMode} mode`, async (t) => {
        const sessionID = `ses_priorities_${randomUUID()}`
        const h = await createHousekeepingHarness(t, {
            messages: v2FixtureMessages(`ses_fixture_${randomUUID()}`),
        })
        const v2Harness = await createV2Harness(t, {
            root: h.root,
            sessionID,
            compressMode,
            contextMessages: toV2History(v2FixtureMessages(sessionID)),
        })
        const source = [
            {
                id: "msg_source_3",
                role: "user",
                content: [{ type: "text", text: "Selected user" }],
            },
            {
                id: "msg_source_4",
                role: "assistant",
                content: [{ type: "tool-call", id: "call_priority", name: "read", input: {} }],
            },
            {
                role: "tool",
                content: [
                    {
                        type: "tool-result",
                        id: "call_priority",
                        result: { type: "text", value: "Read output" },
                    },
                ],
            },
        ]
        const before = structuredClone(source)
        const request = { sessionID, messages: source, options: {} }
        await v2Harness.projectContext(request)
        for (const index of [0, 2]) {
            if (compressMode === "message")
                assert.match(JSON.stringify(request.messages[index]), /priority=\\"low\\"/)
            else assert.doesNotMatch(JSON.stringify(request.messages[index]), /priority=/)
        }
        assert.deepEqual(source, before)
    })
}

for (const limit of [1000, 2000, undefined]) {
    test(`v2 model context limit connects percentage nudge policy for ${limit ?? "missing model"}`, async (t) => {
        const sessionID = `ses_model_limit_${randomUUID()}`
        const h = await createHousekeepingHarness(t, {
            messages: v2FixtureMessages(`ses_fixture_${randomUUID()}`),
        })
        const directory = join(h.root, ".opencode", "dcp-prompts", "overrides")
        await mkdir(directory, { recursive: true })
        await writeFile(
            join(directory, "context-limit-nudge.md"),
            "Close the parser work before continuing.",
        )
        const history = toV2History(v2FixtureMessages(sessionID))
        history.find((message) => message.id === "msg_source_2")!.tokens = {
            input: 500,
            output: 100,
            reasoning: 0,
            cache: { read: 0, write: 0 },
        }
        const v2Harness = await createV2Harness(t, {
            root: h.root,
            sessionID,
            contextMessages: history,
            customPrompts: true,
            nudgeForce: "strong",
            maxContextLimit: "50%",
            models: [
                { id: "test", providerID: "other", limit: { context: 100 } },
                ...(limit === undefined
                    ? []
                    : [{ id: "test", providerID: "test", limit: { context: limit } }]),
            ],
        })
        const request = {
            sessionID,
            messages: [
                {
                    id: "msg_source_1",
                    role: "user",
                    content: [{ type: "text", text: "First user" }],
                },
                {
                    id: "msg_source_2",
                    role: "assistant",
                    content: [{ type: "text", text: "Assistant reply" }],
                },
                {
                    id: "msg_source_3",
                    role: "user",
                    content: [{ type: "text", text: "Next user" }],
                },
            ],
            options: {},
        }
        await v2Harness.projectContext(request)
        if (limit === 1000)
            assert.match(
                JSON.stringify(request.messages),
                /Close the parser work before continuing/,
            )
        else
            assert.doesNotMatch(
                JSON.stringify(request.messages),
                /Close the parser work before continuing/,
            )
        assert.deepEqual(v2Harness.host.model.list.mock.calls[0]?.arguments, [
            { location: { directory: h.root } },
        ])
    })
}

for (const variant of ["strong", "soft", "manual", "denied"] as const) {
    test(`v2 nudges connect shared turn policy in ${variant} mode`, async (t) => {
        const sessionID = `ses_nudges_${randomUUID()}`
        const h = await createHousekeepingHarness(t, {
            messages: v2FixtureMessages(`ses_fixture_${randomUUID()}`),
        })
        const overrideDirectory = join(h.root, ".opencode", "dcp-prompts", "overrides")
        await mkdir(overrideDirectory, { recursive: true })
        await writeFile(
            join(overrideDirectory, "turn-nudge.md"),
            "Remember the closed parser work.",
        )
        const v2Harness = await createV2Harness(t, {
            root: h.root,
            sessionID,
            customPrompts: true,
            nudgeForce: variant === "soft" ? "soft" : "strong",
            manualModeEnabled: variant === "manual",
            compressPermission: variant === "denied" ? "deny" : "allow",
            contextMessages: toV2History(v2FixtureMessages(sessionID)),
        })
        const source = [
            { id: "msg_source_1", role: "user", content: [{ type: "text", text: "First user" }] },
            {
                id: "msg_source_2",
                role: "assistant",
                content: [{ type: "tool-call", id: "call_nudge", name: "read", input: {} }],
            },
            {
                role: "tool",
                content: [
                    {
                        type: "tool-result",
                        id: "call_nudge",
                        result: { type: "text", value: "Read output" },
                    },
                ],
            },
            { id: "msg_source_3", role: "user", content: [{ type: "text", text: "Next user" }] },
        ]
        const before = structuredClone(source)
        const request = { sessionID, messages: source, options: {} }
        await v2Harness.projectContext(request)
        const target = variant === "soft" ? 1 : 3
        if (variant === "strong" || variant === "soft") {
            assert.match(
                JSON.stringify(request.messages[target]),
                /Remember the closed parser work\./,
            )
            assert.equal(
                JSON.stringify(request.messages).match(/Remember the closed parser work\./g)
                    ?.length,
                1,
            )
        } else
            assert.doesNotMatch(JSON.stringify(request.messages), /Remember the closed parser work/)
        const assistant = request.messages[1]
        assert.deepEqual(
            assistant.content.find((part) => part.type === "tool-call"),
            before[1].content[0],
        )
        assert.deepEqual(source, before)
        const replay = { sessionID, messages: structuredClone(request.messages), options: {} }
        await v2Harness.projectContext(replay)
        assert.equal(
            JSON.stringify(replay.messages).match(/Remember the closed parser work\./g)?.length ??
                0,
            variant === "strong" || variant === "soft" ? 1 : 0,
        )
    })
}

test("v2 message references suppress annotation for denied compression and active housekeeping", async (t) => {
    const sessionID = `ses_refs_suppressed_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const source = [
        { id: "msg_source_1", role: "user", content: [{ type: "text", text: "Keep user" }] },
    ]
    const denied = await createV2Harness(t, {
        root: h.root,
        sessionID,
        compressPermission: "deny",
        contextMessages: toV2History(h.history),
    })
    const request = { sessionID, messages: structuredClone(source), options: {} }
    await denied.projectContext(request)
    assert.deepEqual(request.messages, source)
    await h.enter()
    const active = await createV2Harness(t, {
        root: h.root,
        sessionID,
        contextMessages: toV2History(h.history),
    })
    const activeRequest = { sessionID, messages: structuredClone(source), options: {} }
    await active.projectContext(activeRequest)
    assert.deepEqual(activeRequest.messages, source)
})

test("v2 block projection replaces committed coverage and keeps split tool results paired", async (t) => {
    const sessionID = `ses_projection_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await seedCommittedMemo(h, { action: "append", textItems: ["Keep the final constraint."] })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original findings.",
        committedRewrites: ["Selected committed findings."],
    })
    const v2Harness = await createV2Harness(t, { root: h.root, sessionID, contextMessages })
    const source = [
        {
            id: "msg_source_1",
            role: "user",
            content: [{ type: "text", text: "Original user text" }],
        },
        {
            id: "msg_source_2",
            role: "assistant",
            content: [
                { type: "text", text: "Original assistant text" },
                { type: "tool-call", id: "call_covered", name: "read", input: {} },
            ],
        },
        {
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    id: "call_covered",
                    result: { type: "text", value: "Covered output" },
                },
            ],
        },
        { id: "msg_source_3", role: "user", content: [{ type: "text", text: "Keep this user" }] },
        {
            id: "msg_source_4",
            role: "assistant",
            content: [{ type: "tool-call", id: "call_kept", name: "read", input: {} }],
        },
        {
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    id: "call_kept",
                    result: { type: "text", value: "Keep output" },
                },
            ],
        },
    ]
    const before = structuredClone(source)
    const request = { sessionID, messages: source, options: {} }
    await v2Harness.projectContext(request)
    assert.equal(request.messages.length, 5)
    assert.equal(request.messages[0].role, "user")
    assert.deepEqual(request.messages[0].content, [
        {
            type: "text",
            text: wrapCompressedSummary(1, "Selected committed findings.", "m0001-m0002"),
        },
    ])
    assert.equal(request.messages[1].id, "msg_dcp_memo")
    assert.match(JSON.stringify(request.messages[1]), /Keep the final constraint/)
    assert.match(JSON.stringify(request.messages[2]), /Keep this user/)
    assert.match(JSON.stringify(request.messages[2]), /m0003/)
    assert.equal(request.messages[3], source[4])
    assert.match(JSON.stringify(request.messages[4]), /Keep output/)
    assert.match(JSON.stringify(request.messages[4]), /m0004/)
    assert.deepEqual(source, before)
})

test("v2 block projection keeps draft rewrites private and requires a selected anchor", async (t) => {
    const sessionID = `ses_projection_draft_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Committed summary.",
        stagedRewrite: "Private draft summary.",
    })
    const v2Harness = await createV2Harness(t, { root: h.root, sessionID, contextMessages })
    const source = [
        { id: "msg_source_1", role: "user", content: [{ type: "text", text: "First" }] },
        { id: "msg_source_2", role: "assistant", content: [{ type: "text", text: "Second" }] },
        { id: "msg_source_3", role: "user", content: [{ type: "text", text: "Keep" }] },
    ]
    const committed = await persistedBlock(sessionID)
    const request = { sessionID, messages: source, options: {} }
    await v2Harness.projectContext(request)
    assert.deepEqual(request.messages[0].content, [{ type: "text", text: committed.summary }])
    assert.doesNotMatch(JSON.stringify(request), /Private draft summary/)
    const noAnchor = { sessionID, messages: [source[2]], options: {} }
    await v2Harness.projectContext(noAnchor)
    assert.deepEqual(noAnchor.messages, [source[2]])
})

async function persistedBlock(sessionID: string): Promise<any> {
    const fixture = JSON.parse(await readFile(getSessionFilePath(sessionID), "utf-8")) as any
    return Object.values(fixture?.prune?.messages?.blocksById ?? {})[0]
}

async function persistedBlockVersion(sessionID: string): Promise<number | undefined> {
    const fixture = JSON.parse(await readFile(getSessionFilePath(sessionID), "utf-8")) as any
    return Object.values(fixture?.prune?.messages?.blocksById ?? {})[0]?.activeVersionIndex
}

function toolExecutionContext(h: { root: string; sessionID: string }, callID: string) {
    return {
        sessionID: h.sessionID,
        messageID: `message-${callID}`,
        callID,
        agent: "assistant",
        directory: h.root,
        worktree: h.root,
        abort: new AbortController().signal,
        ask: async () => {},
        metadata(_value: unknown) {},
    }
}

async function readPersistedSkillState(h: {
    sessionID: string
}): Promise<{ loadedSkills: SkillContext[]; protectedSkills: SkillContext[] }> {
    try {
        const payload = JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf-8")) as {
            loadedSkills?: SkillContext[]
            protectedSkills?: SkillContext[]
        }
        return {
            loadedSkills: payload.loadedSkills ?? [],
            protectedSkills: payload.protectedSkills ?? [],
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
            return { loadedSkills: [], protectedSkills: [] }
        throw error
    }
}

test("server registers housekeeping boundaries and the host execution guard, and abolishes save_summary", async (t) => {
    const { hooks } = await createServerHooks(t)
    assert.equal(typeof hooks.tool?.enter_housekeeping?.execute, "function")
    assert.equal(typeof hooks.tool?.leave_housekeeping?.execute, "function")
    assert.equal(typeof hooks["tool.execute.before"], "function")
    assert.equal(hooks.tool?.save_summary, undefined)
    for (const name of [
        "compress",
        "edit_memo",
        "read_memo",
        "rewrite_summary",
        "expand_block",
        "edit_summary",
        "append_summary",
        "toggle_summary_version",
        "fetch_summary_versions",
        "recall_compressed",
    ]) {
        assert.equal(typeof hooks.tool?.[name]?.execute, "function", name)
    }
})

test("server publishes boundary tools as primary tools and uses leave instead of save_summary", async (t) => {
    const { hooks } = await createServerHooks(t)
    const config: any = { experimental: { primary_tools: ["read"] } }
    await hooks.config!(config)
    assert.ok(config.experimental.primary_tools.includes("read"))
    assert.ok(config.experimental.primary_tools.includes("enter_housekeeping"))
    assert.ok(config.experimental.primary_tools.includes("leave_housekeeping"))
    assert.ok(!config.experimental.primary_tools.includes("save_summary"))
    assert.equal(config.permission.save_summary, undefined)
    assert.equal(config.permission.enter_housekeeping, "allow")
    assert.equal(config.permission.leave_housekeeping, "allow")
})

for (const permission of ["ask", "deny"]) {
    test(`server preserves explicit ${permission} permission for both housekeeping boundaries`, async (t) => {
        const { hooks } = await createServerHooks(t)
        const config: any = {
            permission: { enter_housekeeping: permission, leave_housekeeping: permission },
        }
        await hooks.config!(config)
        assert.equal(config.permission.enter_housekeeping, permission)
        assert.equal(config.permission.leave_housekeeping, permission)
        assert.equal(config.permission.save_summary, undefined)
    })
}

test("initially denied compression does not publish an entry tool that enables mutations", async (t) => {
    const { hooks } = await createServerHooks(t, "deny")
    assert.equal(hooks.tool?.compress, undefined)
    assert.equal(hooks.tool?.enter_housekeeping, undefined)
    const config: any = {}
    await hooks.config!(config)
    assert.ok(!(config.experimental?.primary_tools ?? []).includes("enter_housekeeping"))
    assert.equal(hooks.tool?.save_summary, undefined)
})

test("server definition hook adds force to the host skill schema without altering host inputs", async (t) => {
    const { hooks } = await createServerHooks(t)
    const define = hooks["tool.definition"] as any
    assert.equal(typeof define, "function")

    const parameters = { native: { marker: "skill-parameters" } }
    const output: any = {
        description: "Load a native skill",
        parameters,
        jsonSchema: {
            type: "object",
            properties: { name: { type: "string", description: "Native skill name" } },
            required: ["name"],
            additionalProperties: false,
        },
    }

    await define({ toolID: "skill" }, output)

    assert.equal(output.description, "Load a native skill")
    assert.equal(output.parameters, parameters)
    assert.equal(output.jsonSchema.properties.name.type, "string")
    assert.equal(output.jsonSchema.properties.force.type, "boolean")
    assert.equal(output.jsonSchema.required.includes("name"), true)
    assert.equal(output.jsonSchema.required.includes("force"), false)

    const unrelated: any = {
        description: "Read a file",
        parameters: { read: true },
        jsonSchema: { type: "object", properties: { path: { type: "string" } } },
    }
    const snapshot = structuredClone(unrelated)
    await define({ toolID: "read" }, unrelated)
    assert.deepEqual(unrelated, snapshot)
})

test("server skill lifecycle persists a load and rejects a duplicate before the host runner", async (t) => {
    const { h, hooks } = await createServerHooks(t)
    const before = hooks["tool.execute.before"]!
    const after = hooks["tool.execute.after"]
    assert.equal(typeof after, "function")
    assert.equal(typeof hooks.tool?.unload_skill?.execute, "function")

    const args = { name: "demo" }
    let hostCalls = 0
    await before({ tool: "skill", sessionID: h.sessionID, callID: "load-demo" }, { args })
    assert.deepEqual((await readPersistedSkillState(h)).loadedSkills, [])

    const hostResult = await (async () => {
        hostCalls += 1
        return {
            title: "Load demo",
            output: "Native skill body",
            metadata: { name: "demo", dir: "/skills/demo" },
        }
    })()
    await after!(
        { tool: "skill", sessionID: h.sessionID, callID: "load-demo", args },
        {
            title: hostResult.title,
            output: hostResult.output,
            metadata: hostResult.metadata,
        },
    )

    assert.equal(hostCalls, 1)
    const persisted = await readPersistedSkillState(h)
    assert.deepEqual(
        persisted.loadedSkills.map((record) => record.name),
        ["demo"],
    )
    assert.equal(persisted.loadedSkills[0]!.callId, "load-demo")
    assert.equal(persisted.loadedSkills[0]!.output, "Native skill body")
    assert.deepEqual(persisted.protectedSkills, [])

    await assert.rejects(
        before(
            { tool: "skill", sessionID: h.sessionID, callID: "duplicate" },
            { args: { name: "demo" } },
        ),
        /already|loaded|force/i,
    )
    assert.equal(hostCalls, 1)

    const status = await hooks.tool!.unload_skill!.execute(
        { name: "demo" } as any,
        toolExecutionContext(h, "unload-demo") as any,
    )
    assert.equal(typeof status, "string")
    assert.ok(status.length > 0)
    const afterUnload = await readPersistedSkillState(h)
    assert.deepEqual(afterUnload.loadedSkills, [])
    assert.deepEqual(afterUnload.protectedSkills, [])
})

test("server composes the housekeeping guard before the host skill lifecycle", async (t) => {
    const { h, hooks } = await createServerHooks(t)
    const before = hooks["tool.execute.before"]!
    const after = hooks["tool.execute.after"]
    assert.equal(typeof after, "function")

    const args = { name: "demo" }
    await before({ tool: "skill", sessionID: h.sessionID, callID: "load-demo" }, { args })
    await after!(
        { tool: "skill", sessionID: h.sessionID, callID: "load-demo", args },
        {
            title: "Load demo",
            output: "Native skill body",
            metadata: { name: "demo", dir: "/skills/demo" },
        },
    )

    const enter = hooks.tool?.enter_housekeeping
    assert.equal(typeof enter?.execute, "function")
    const entryMessage = structuredClone(h.history[h.history.length - 1]!)
    entryMessage.info.id = "message-enter"
    entryMessage.parts = [
        {
            type: "tool",
            id: "part-enter",
            messageID: "message-enter",
            sessionID: h.sessionID,
            tool: "enter_housekeeping",
            callID: "enter",
            state: { status: "running", input: {}, time: { start: 1 } },
        },
    ]
    h.setHistory([...h.history, entryMessage])
    await enter!.execute({} as any, toolExecutionContext(h, "enter") as any)

    try {
        await assert.rejects(
            before(
                { tool: "bash", sessionID: h.sessionID, callID: "blocked" },
                { args: { command: "pwd" } },
            ),
            /housekeeping/i,
        )
        await assert.rejects(
            before(
                { tool: "skill", sessionID: h.sessionID, callID: "duplicate" },
                { args: { name: "demo" } },
            ),
            /already|loaded|force/i,
        )
    } finally {
        const leave = hooks.tool?.leave_housekeeping
        assert.equal(typeof leave?.execute, "function")
        await leave!.execute({ force: true } as any, toolExecutionContext(h, "leave") as any)
    }
})

test("server registers unload_skill and uses the existing default allow conventions", async (t) => {
    const { hooks } = await createServerHooks(t)
    assert.equal(typeof hooks.tool?.unload_skill?.execute, "function")

    const config: any = { experimental: { primary_tools: ["read"] } }
    await hooks.config!(config)
    assert.ok(config.experimental.primary_tools.includes("read"))
    assert.ok(config.experimental.primary_tools.includes("unload_skill"))
    assert.equal(config.permission.unload_skill, "allow")
    assert.equal(config.permission.skill, undefined)
})

for (const permission of ["ask", "deny"]) {
    test(`server preserves explicit ${permission} permission for unload_skill and host skill`, async (t) => {
        const { hooks } = await createServerHooks(t)
        assert.equal(typeof hooks.tool?.unload_skill?.execute, "function")

        const config: any = { permission: { unload_skill: permission, skill: permission } }
        await hooks.config!(config)
        assert.equal(config.permission.unload_skill, permission)
        assert.equal(config.permission.skill, permission)
    })
}

test("denied compression omits unload_skill while keeping host lifecycle hooks and host skill permission", async (t) => {
    const { hooks } = await createServerHooks(t, "deny")
    assert.equal(hooks.tool?.unload_skill, undefined)
    assert.equal(typeof hooks["tool.definition"], "function")
    assert.equal(typeof hooks["tool.execute.after"], "function")

    const config: any = { permission: { skill: "ask" } }
    await hooks.config!(config)
    assert.equal(config.permission.skill, "ask")
    assert.equal(config.permission.unload_skill, undefined)
    assert.ok(!(config.experimental?.primary_tools ?? []).includes("unload_skill"))
})

test("wildcard deny disables compress", () => {
    assert.equal(compressDisabledByOpencode({ "*": "deny" }), true)
})

test("later explicit compress allow overrides wildcard deny", () => {
    assert.equal(
        compressDisabledByOpencode({
            "*": "deny",
            compress: "allow",
        }),
        false,
    )
})

test("agent wildcard deny disables compress even when global config allows it", () => {
    assert.equal(
        resolveEffectiveCompressPermission(
            "allow",
            {
                global: { question: "allow" },
                agents: {
                    fast: { "*": "deny", question: "allow" },
                },
            },
            "fast",
        ),
        "deny",
    )
})

test("agent explicit allow overrides global wildcard deny", () => {
    assert.equal(
        resolveEffectiveCompressPermission(
            "allow",
            {
                global: { "*": "deny" },
                agents: {
                    build: { compress: "allow" },
                },
            },
            "build",
        ),
        "allow",
    )
})

test("permission wildcards follow opencode-style matching", () => {
    assert.equal(compressDisabledByOpencode({ "c?mpress": "deny" }), true)
})

test("pattern-specific denies do not disable the whole tool", () => {
    assert.equal(
        compressDisabledByOpencode({
            compress: {
                "/tmp/*": "deny",
            },
        }),
        false,
    )
})

test("compress permission resolution works without Array.findLast", () => {
    const originalFindLast = Array.prototype.findLast

    try {
        delete (Array.prototype as Array<unknown> & { findLast?: unknown }).findLast

        assert.equal(
            compressDisabledByOpencode({
                "*": "deny",
                compress: "allow",
            }),
            false,
        )
    } finally {
        Array.prototype.findLast = originalFindLast
    }
})

test("explicit compress permissions are detected", () => {
    assert.equal(hasExplicitToolPermission({ compress: "ask" }, "compress"), true)
    assert.equal(hasExplicitToolPermission({ "*": "deny" }, "compress"), false)
})

test("explicit permission detection works without Object.hasOwn", () => {
    const originalHasOwn = Object.hasOwn

    try {
        delete (Object as typeof Object & { hasOwn?: unknown }).hasOwn

        assert.equal(hasExplicitToolPermission({ compress: "ask" }, "compress"), true)
        assert.equal(hasExplicitToolPermission({ "*": "deny" }, "compress"), false)
    } finally {
        Object.hasOwn = originalHasOwn
    }
})

test("enabled v2 setup registers a directly usable read_memo with v2 identity and permission", async (t) => {
    const sessionID = `ses_native_read_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await seedCommittedMemo(h, {
        action: "append",
        topics: [
            {
                topicTitle: "Plan",
                textItems: ["Keep parser boundary."],
                topics: [{ topicTitle: "Nested", textItems: ["Use documented API."] }],
            },
        ],
    })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        sessionInfo: {
            id: h.sessionID,
            agent: "assistant",
            model: { providerID: "test", id: "test" },
        },
    })

    const definition = v2Harness.tool("read_memo")
    assert.ok(definition, "read_memo must be registered")
    assert.equal(definition.input?.type, "object")
    assert.equal(definition.options?.codemode, false)

    const result = await v2Harness.readMemo({}, { messageID: "msg_read_1", callID: "call_read_1" })
    assert.equal(typeof result.content, "string")
    assert.equal(result.content, "# Plan\nKeep parser boundary.\n## Nested\nUse documented API.")

    assert.ok(v2Harness.context.mock.callCount() > 0)
    for (const call of v2Harness.context.mock.calls)
        assert.deepEqual(call.arguments[0], { sessionID: h.sessionID })
    assert.ok(v2Harness.get.mock.callCount() > 0)
    for (const call of v2Harness.get.mock.calls)
        assert.deepEqual(call.arguments[0], { sessionID: h.sessionID })
    assert.deepEqual(v2Harness.assertPermission.mock.calls.at(-1)?.arguments[0], {
        sessionID: h.sessionID,
        agent: "assistant",
        action: "read_memo",
        resources: ["*"],
        source: { type: "tool", messageID: "msg_read_1", id: "call_read_1" },
    })
    assert.equal("prompt" in v2Harness.host.session, false)
    assert.equal("generate" in v2Harness.host.session, false)
})

test("empty v2 memo stays empty across sessions, simultaneous reads and separate setups", async (t) => {
    const emptySessionID = `ses_native_empty_${randomUUID()}`
    const empty = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(emptySessionID),
    })
    const otherSessionID = `ses_native_other_${randomUUID()}`
    const other = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(otherSessionID),
    })
    await seedCommittedMemo(other, { action: "append", textItems: ["Second session memo."] })

    const firstSetup = await createV2Harness(t, {
        root: empty.root,
        sessionID: empty.sessionID,
        contextMessages: toV2History(empty.history),
    })
    const secondSetup = await createV2Harness(t, {
        root: empty.root,
        sessionID: empty.sessionID,
        contextMessages: toV2History(empty.history),
    })
    firstSetup.context.mock.mockImplementation(async ({ sessionID }) =>
        toV2History(sessionID === other.sessionID ? other.history : empty.history),
    )
    firstSetup.get.mock.mockImplementation(async ({ sessionID }) => ({ id: sessionID }))

    assert.equal((await firstSetup.readMemo()).content, "(memo is empty)")
    assert.equal((await secondSetup.readMemo()).content, "(memo is empty)")
    const [simultaneousEmpty, simultaneousOther] = await Promise.all([
        firstSetup.readMemo(),
        firstSetup.readMemo({}, { sessionID: other.sessionID }),
    ])
    assert.equal(simultaneousEmpty.content, "(memo is empty)")
    assert.equal(simultaneousOther.content, "Second session memo.")
    assert.equal((await firstSetup.readMemo()).content, "(memo is empty)")
})

test("v2 read returns the staged memo from an active checkpoint and repeats unchanged", async (t) => {
    const sessionID = `ses_native_staged_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await seedCommittedMemo(h, { action: "append", textItems: ["Committed memo."] })
    const suffix = nextV2FixtureSuffix()
    await h.run(
        "enter_housekeeping",
        {},
        { messageID: `msg_enter_${suffix}`, callID: `call_enter_${suffix}` },
    )
    await h.run(
        "edit_memo",
        { action: "append", textItems: ["Staged memo."] },
        { messageID: `msg_edit_${suffix}`, callID: `call_edit_${suffix}` },
    )
    const workspace = h.ctx.state.housekeeping
    assert.ok(workspace)
    const episode = h.ctx.state.housekeepingHistory.find(
        (entry) => entry.id === workspace.reference.episodeId,
    )
    assert.ok(episode, "v2 housekeeping history must include the active entry")
    const contextMessages = toV2History(h.history)
    const entryCall = contextMessages
        .flatMap((message) => (message.type === "assistant" ? message.content : []))
        .find(
            (part: any) =>
                part.type === "tool" &&
                part.name === "enter_housekeeping" &&
                part.id === episode.entryCallId,
        )
    assert.ok(entryCall, "v2 history must include the active entry call")

    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    assert.ok(v2Harness.tool("read_memo"))
    const first = await v2Harness.readMemo()
    assert.equal(first.content, "Committed memo.\nStaged memo.")
    assert.notEqual(first.content, "Committed memo.")
    const secondRead = await v2Harness.readMemo()
    assert.equal(secondRead.content, first.content)
})

for (const status of ["completed", "running", "failed"] as const) {
    test(`v2 ${status} compaction keeps the staged memo while only completion resets summaries`, async (t) => {
        const sessionID = `ses_native_compaction_${status}_${randomUUID()}`
        const h = await createHousekeepingHarness(t, {
            messages: v2FixtureMessages(sessionID),
        })
        const baseHistory = await seedCompressedMemoFixture(h)
        const v2Harness = await createV2Harness(t, {
            root: h.root,
            sessionID: h.sessionID,
            contextMessages: baseHistory,
        })
        assert.ok(v2Harness.tool("read_memo"))
        assert.equal((await v2Harness.readMemo()).content, "Committed memo.\nStaged memo.")

        const compaction = v2Compaction(status, 100)
        v2Harness.setContext(status === "completed" ? [compaction] : [...baseHistory, compaction])
        const result = await v2Harness.readMemo()
        assert.equal(result.content, "Committed memo.\nStaged memo.")
        assert.equal(await persistedBlockVersion(h.sessionID), status === "completed" ? 0 : 1)
    })
}

test("v2 history read failure rejects instead of returning a stale memo", async (t) => {
    const sessionID = `ses_native_history_failure_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await seedCommittedMemo(h, { action: "append", textItems: ["Persisted memo."] })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        contextError: new Error("v2 history read failed"),
    })
    assert.ok(v2Harness.tool("read_memo"))
    await assert.rejects(v2Harness.readMemo(), /history/i)
})

test("v2 session metadata read failure rejects instead of returning a stale memo", async (t) => {
    const sessionID = `ses_native_metadata_failure_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await seedCommittedMemo(h, { action: "append", textItems: ["Persisted memo."] })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        getError: new Error("v2 session metadata read failed"),
    })
    assert.ok(v2Harness.tool("read_memo"))
    await assert.rejects(v2Harness.readMemo(), /metadata/i)
})

test("v2 permission rejection prevents history reads and memo results", async (t) => {
    const sessionID = `ses_native_permission_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await seedCommittedMemo(h, { action: "append", textItems: ["Persisted memo."] })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        assertError: new Error("permission denied"),
    })
    assert.ok(v2Harness.tool("read_memo"))
    let returned: unknown
    await assert.rejects(async () => {
        returned = await v2Harness.readMemo()
    }, /permission|denied/i)
    assert.equal(returned, undefined)
    assert.ok(v2Harness.assertPermission.mock.callCount() > 0)
    assert.equal(v2Harness.context.mock.callCount(), 0)
    assert.equal(v2Harness.get.mock.callCount(), 0)
})

test("DCP compression deny omits the v2 read_memo tool", async (t) => {
    const sessionID = `ses_native_denied_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        compressPermission: "deny",
    })
    assert.equal(v2Harness.tool("read_memo"), undefined)
})

test("v2 read rejects a disallowed subagent and permits it when subagents are allowed", async (t) => {
    const sessionID = `ses_native_subagent_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const sessionInfo = { id: h.sessionID, parentID: "msg_parent_session" }
    const disallowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        sessionInfo,
        allowSubAgents: false,
    })
    assert.ok(disallowed.tool("read_memo"))
    await assert.rejects(disallowed.readMemo(), /subagent|sub-agent|parent/i)

    const allowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        sessionInfo,
        allowSubAgents: true,
    })
    assert.ok(allowed.tool("read_memo"))
    assert.equal((await allowed.readMemo()).content, "(memo is empty)")
})

test("disabled v2 plugin registers no tools or hooks", async (t) => {
    const sessionID = `ses_native_disabled_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        enabled: false,
    })
    assert.deepEqual(v2Harness.definitions, [])
    assert.equal(v2Harness.hook.mock.callCount(), 0)
    assert.equal(v2Harness.toolHook.mock.callCount(), 0)
    assert.equal(v2Harness.transform.mock.callCount(), 0)
})

test("v2 setup registers housekeeping definitions with v2 schemas and codemode disabled", async (t) => {
    const sessionID = `ses_native_definitions_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })

    for (const name of ["enter_housekeeping", "edit_memo", "read_memo", "leave_housekeeping"]) {
        const definition = v2Harness.requiredTool(name)
        assert.equal(definition.input?.type, "object", `${name} input must be a JSON object schema`)
        assert.equal(definition.options?.codemode, false, `${name} must be directly executable`)
        assert.equal(typeof definition.description, "string")
        assert.ok(definition.description.length > 0)
    }

    const enter = v2Harness.requiredTool("enter_housekeeping")
    assert.deepEqual(Object.keys(enter.input.properties ?? {}), [])
    assert.match(enter.description, /Enter housekeeping mode/i)

    const edit = v2Harness.requiredTool("edit_memo")
    assert.ok(edit.input.required.includes("action"))
    const editProperties = edit.input.properties
    for (const field of ["action", "parent", "after", "textItems", "topics", "path"])
        assert.ok(field in editProperties, `edit_memo schema must expose ${field}`)
    for (const action of ["append", "remove", "clear"])
        assert.ok(editProperties.action.enum.includes(action))
    let topicSchema = editProperties.topics.items
    let topicDepth = 0
    while (topicSchema?.properties?.topicTitle) {
        assert.ok(topicSchema.required.includes("topicTitle"))
        topicDepth += 1
        if (topicDepth === 3) {
            assert.equal(topicSchema.properties.topics.type, "array")
            assert.equal(topicSchema.properties.topics.items, false)
        }
        topicSchema = topicSchema.properties.topics?.items
    }
    assert.equal(topicDepth, 3, "memo tool interface must expose three topic levels")

    const leave = v2Harness.requiredTool("leave_housekeeping")
    assert.equal(leave.input.properties.force.type, "boolean")
    assert.match(leave.description, /Commit the accumulated housekeeping draft/i)

    const read = v2Harness.requiredTool("read_memo")
    assert.match(read.description, /persistent memo block/i)
})

test("v2 entry seeds todos, returns guidance, repeats the same call and rejects recursive entry", async (t) => {
    const sessionID = `ses_native_entry_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const entryMessageID = "msg_native_entry"
    const entryCallID = "call_native_entry"
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            "msg_native_todo",
            "call_native_todo",
            "todowrite",
            { todos: [{ content: "Entry todo", status: "in_progress" }] },
            {
                created: 10,
                metadata: { todos: [{ content: "Metadata todo", status: "completed" }] },
                text: '[{"content":"Output todo","status":"completed"}]',
            },
        ),
    )
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entryMessageID,
            entryCallID,
            "enter_housekeeping",
            {},
            { status: "running", created: 20 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })

    const guidance = await v2Harness.execute(
        "enter_housekeeping",
        {},
        { messageID: entryMessageID, callID: entryCallID },
    )
    assert.match(guidance, /HOUSEKEEPING ENTRY/)
    assert.match(guidance, /m0001[\s\S]*m0005/)
    assert.match(guidance, /Eligible messages: 5/)
    assert.match(guidance, /leave_housekeeping/)
    assert.match(guidance, /edit_memo/)
    assert.equal(
        await v2Harness.execute(
            "enter_housekeeping",
            {},
            { messageID: entryMessageID, callID: entryCallID },
        ),
        guidance,
    )
    await assert.rejects(
        v2Harness.execute(
            "enter_housekeeping",
            {},
            { messageID: "msg_native_entry_distinct", callID: "call_native_entry_distinct" },
        ),
        /already|recursive|active/i,
    )

    const memo = await v2Harness.readMemo()
    assert.equal(memo.content, '# Todo status\n[{"content":"Entry todo","status":"in_progress"}]')
    assert.deepEqual(v2Harness.assertPermission.mock.calls.at(-1)?.arguments[0], {
        sessionID: h.sessionID,
        agent: "assistant",
        action: "read_memo",
        resources: ["*"],
        source: { type: "tool", messageID: "msg_read_memo", id: "call_read_memo" },
    })
    assert.equal("messages" in v2Harness.host.session, false)
    assert.equal("todo" in v2Harness.host.session, false)
})

test("v2 todos use the latest completed todowrite input and ignore later running or error calls", async (t) => {
    const sessionID = `ses_native_todos_latest_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const entryMessageID = "msg_native_todo_entry"
    const entryCallID = "call_native_todo_entry"
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            "msg_native_todo_old",
            "call_native_todo_old",
            "todowrite",
            { todos: [{ content: "Old todo", status: "pending" }] },
            { created: 10 },
        ),
    )
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            "msg_native_todo_current",
            "call_native_todo_current",
            "todowrite",
            {
                todos: [
                    { content: "Current todo", status: "in_progress", priority: "high" },
                    { content: "", status: "completed" },
                    { content: 7, status: "completed" },
                    { content: "Malformed status", status: "blocked" },
                ],
            },
            {
                created: 20,
                metadata: { todos: [{ content: "Metadata todo", status: "completed" }] },
                text: '[{"content":"Output todo","status":"completed"}]',
            },
        ),
    )
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            "msg_native_todo_running",
            "call_native_todo_running",
            "todowrite",
            { todos: [{ content: "Running todo", status: "completed" }] },
            { status: "running", created: 30 },
        ),
    )
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            "msg_native_todo_error",
            "call_native_todo_error",
            "todowrite",
            { todos: [{ content: "Error todo", status: "completed" }] },
            { status: "error", text: "todowrite failed", created: 40 },
        ),
    )
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entryMessageID,
            entryCallID,
            "enter_housekeeping",
            {},
            { status: "running", created: 50 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })

    await v2Harness.execute(
        "enter_housekeeping",
        {},
        { messageID: entryMessageID, callID: entryCallID },
    )
    const memo = await v2Harness.readMemo()
    assert.equal(
        memo.content,
        '# Todo status\n[{"content":"Current todo","status":"in_progress"},{"content":"Malformed status","status":"pending"}]',
    )
})

test("v2 todos stay empty without a completed todowrite call", async (t) => {
    const sessionID = `ses_native_todos_empty_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const entryMessageID = "msg_native_todo_empty_entry"
    const entryCallID = "call_native_todo_empty_entry"
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            "msg_native_todo_empty_running",
            "call_native_todo_empty_running",
            "todowrite",
            { todos: [{ content: "Running todo", status: "pending" }] },
            { status: "running", created: 10 },
        ),
    )
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            "msg_native_todo_empty_error",
            "call_native_todo_empty_error",
            "todowrite",
            { todos: [{ content: "Error todo", status: "pending" }] },
            { status: "error", text: "todowrite failed", created: 20 },
        ),
    )
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entryMessageID,
            entryCallID,
            "enter_housekeeping",
            {},
            { status: "running", created: 30 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })

    await v2Harness.execute(
        "enter_housekeeping",
        {},
        { messageID: entryMessageID, callID: entryCallID },
    )
    assert.equal((await v2Harness.readMemo()).content, "# Todo status")
})

test("v2 todos ignore messages at and after the session revert boundary", async (t) => {
    const sessionID = `ses_native_todos_revert_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const entryMessageID = "msg_native_revert_entry"
    const entryCallID = "call_native_revert_entry"
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            "msg_native_revert_old",
            "call_native_revert_old",
            "todowrite",
            { todos: [{ content: "Before revert", status: "pending" }] },
            { created: 10 },
        ),
    )
    contextMessages.push({
        id: "msg_native_revert_boundary",
        type: "user",
        text: "Revert boundary.",
        time: { created: 15 },
    })
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            "msg_native_revert_new",
            "call_native_revert_new",
            "todowrite",
            { todos: [{ content: "After revert", status: "completed" }] },
            { created: 20 },
        ),
    )
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entryMessageID,
            entryCallID,
            "enter_housekeeping",
            {},
            { status: "running", created: 30 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        sessionInfo: {
            id: h.sessionID,
            revert: { messageID: "msg_native_revert_boundary" },
        },
    })

    await v2Harness.execute(
        "enter_housekeeping",
        {},
        { messageID: entryMessageID, callID: entryCallID },
    )
    assert.equal(
        (await v2Harness.readMemo()).content,
        '# Todo status\n[{"content":"Before revert","status":"pending"}]',
    )
})

test("v2 memo edit and leave require an active entry without changing the memo", async (t) => {
    const sessionID = `ses_native_no_entry_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    v2Harness.requiredTool("edit_memo")
    v2Harness.requiredTool("leave_housekeeping")

    await assert.rejects(
        v2Harness.execute(
            "edit_memo",
            { action: "append", textItems: ["No entry."] },
            { messageID: "msg_native_no_entry_edit", callID: "call_native_no_entry_edit" },
        ),
        /enter_housekeeping|before making/i,
    )
    await assert.rejects(
        v2Harness.execute(
            "leave_housekeeping",
            { force: true },
            { messageID: "msg_native_no_entry_leave", callID: "call_native_no_entry_leave" },
        ),
        /enter_housekeeping|not.*housekeeping|no.*active/i,
    )
    assert.equal((await v2Harness.readMemo()).content, "(memo is empty)")
})

test("v2 entry, edit, read, forced leave and retries preserve one published memo", async (t) => {
    const sessionID = `ses_native_flow_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const entry = { messageID: "msg_native_flow_entry", callID: "call_native_flow_entry" }
    const edit = { messageID: "msg_native_flow_edit", callID: "call_native_flow_edit" }
    const leave = { messageID: "msg_native_flow_leave", callID: "call_native_flow_leave" }
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entry.messageID,
            entry.callID,
            "enter_housekeeping",
            {},
            { status: "running", created: 10 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })

    const guidance = await v2Harness.execute("enter_housekeeping", {}, entry)
    assert.match(guidance, /HOUSEKEEPING ENTRY/)
    assert.equal((await v2Harness.readMemo()).content, "# Todo status")

    const editResult = await v2Harness.execute(
        "edit_memo",
        { action: "append", textItems: ["Staged memo."] },
        edit,
    )
    assert.match(editResult, /Memo edited/)
    v2Harness.appendToolCall(
        edit.messageID,
        edit.callID,
        "edit_memo",
        {
            action: "append",
            textItems: ["Staged memo."],
        },
        { text: editResult, created: 20 },
    )
    assert.equal((await v2Harness.readMemo()).content, "Staged memo.\n# Todo status")

    assert.equal(
        await v2Harness.execute(
            "edit_memo",
            { action: "append", textItems: ["Staged memo."] },
            edit,
        ),
        editResult,
    )
    assert.equal((await v2Harness.readMemo()).content, "Staged memo.\n# Todo status")
    await assert.rejects(
        v2Harness.execute(
            "leave_housekeeping",
            {},
            {
                messageID: "msg_native_flow_leave_unforced",
                callID: "call_native_flow_leave_unforced",
            },
        ),
        /finish the compression plan/i,
    )

    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    assert.match(receipt, /Housekeeping complete/)
    assert.match(receipt, /memo updated/)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        {
            text: receipt,
            created: 30,
        },
    )
    assert.equal(await v2Harness.execute("leave_housekeeping", {}, leave), receipt)
    assert.equal((await v2Harness.readMemo()).content, "Staged memo.\n# Todo status")

    const permissionActions = v2Harness.assertPermission.mock.calls.map(
        (call) => (call.arguments[0] as { action: string }).action,
    )
    for (const action of ["enter_housekeeping", "edit_memo", "read_memo", "leave_housekeeping"])
        assert.ok(permissionActions.includes(action), `missing permission assertion for ${action}`)
})

test("v2 invalid memo edits fail without publication", async (t) => {
    const sessionID = `ses_native_invalid_edit_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const entry = { messageID: "msg_native_invalid_entry", callID: "call_native_invalid_entry" }
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entry.messageID,
            entry.callID,
            "enter_housekeeping",
            {},
            { status: "running", created: 10 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)

    await assert.rejects(
        v2Harness.execute(
            "edit_memo",
            { action: "append", textItems: [] },
            { messageID: "msg_native_invalid_append", callID: "call_native_invalid_append" },
        ),
        /append|text item|topic/i,
    )
    await assert.rejects(
        v2Harness.execute(
            "edit_memo",
            { action: "remove", path: "" },
            { messageID: "msg_native_invalid_remove", callID: "call_native_invalid_remove" },
        ),
        /path|non-empty/i,
    )
    assert.equal((await v2Harness.readMemo()).content, "# Todo status")

    const receipt = await v2Harness.execute(
        "leave_housekeeping",
        { force: true },
        { messageID: "msg_native_invalid_leave", callID: "call_native_invalid_leave" },
    )
    v2Harness.appendToolCall(
        "msg_native_invalid_leave",
        "call_native_invalid_leave",
        "leave_housekeeping",
        { force: true },
        {
            text: receipt,
            created: 20,
        },
    )
    assert.equal((await v2Harness.readMemo()).content, "# Todo status")
})

test("v2 entry history failure rejects before state changes and retries cleanly", async (t) => {
    const sessionID = `ses_native_entry_history_failure_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const entry = { messageID: "msg_native_failed_entry", callID: "call_native_failed_entry" }
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entry.messageID,
            entry.callID,
            "enter_housekeeping",
            {},
            { status: "running", created: 10 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        contextError: new Error("v2 history read failed"),
    })
    v2Harness.requiredTool("enter_housekeeping")

    await assert.rejects(
        v2Harness.execute("enter_housekeeping", {}, entry),
        /v2 history read failed/i,
    )
    v2Harness.setContextError(undefined)
    assert.match(await v2Harness.execute("enter_housekeeping", {}, entry), /HOUSEKEEPING ENTRY/)
})

test("v2 edit history failure keeps the memo unchanged and retries without a stale success", async (t) => {
    const sessionID = `ses_native_edit_history_failure_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const entry = {
        messageID: "msg_native_edit_failure_entry",
        callID: "call_native_edit_failure_entry",
    }
    const edit = {
        messageID: "msg_native_edit_failure_edit",
        callID: "call_native_edit_failure_edit",
    }
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entry.messageID,
            entry.callID,
            "enter_housekeeping",
            {},
            { status: "running", created: 10 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)

    v2Harness.setContextError(new Error("v2 history read failed"))
    await assert.rejects(
        v2Harness.execute(
            "edit_memo",
            { action: "append", textItems: ["Should not publish."] },
            edit,
        ),
        /v2 history read failed/i,
    )
    v2Harness.setContextError(undefined)
    assert.equal((await v2Harness.readMemo()).content, "# Todo status")
    assert.match(
        await v2Harness.execute(
            "edit_memo",
            { action: "append", textItems: ["Published once."] },
            edit,
        ),
        /Memo edited/,
    )
    v2Harness.appendToolCall(
        edit.messageID,
        edit.callID,
        "edit_memo",
        {
            action: "append",
            textItems: ["Published once."],
        },
        { text: "Memo edited.", created: 20 },
    )
    assert.equal((await v2Harness.readMemo()).content, "Published once.\n# Todo status")
})

test("v2 leave metadata failure keeps the draft staged and retries without a stale success", async (t) => {
    const sessionID = `ses_native_leave_metadata_failure_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const entry = {
        messageID: "msg_native_leave_failure_entry",
        callID: "call_native_leave_failure_entry",
    }
    const edit = {
        messageID: "msg_native_leave_failure_edit",
        callID: "call_native_leave_failure_edit",
    }
    const leave = {
        messageID: "msg_native_leave_failure_leave",
        callID: "call_native_leave_failure_leave",
    }
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entry.messageID,
            entry.callID,
            "enter_housekeeping",
            {},
            { status: "running", created: 10 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)
    await v2Harness.execute("edit_memo", { action: "append", textItems: ["Staged memo."] }, edit)
    v2Harness.appendToolCall(
        edit.messageID,
        edit.callID,
        "edit_memo",
        {
            action: "append",
            textItems: ["Staged memo."],
        },
        { text: "Memo edited.", created: 20 },
    )

    v2Harness.setGetError(new Error("v2 session metadata read failed"))
    await assert.rejects(
        v2Harness.execute("leave_housekeeping", { force: true }, leave),
        /v2 session metadata read failed/i,
    )
    v2Harness.setGetError(undefined)
    assert.equal((await v2Harness.readMemo()).content, "Staged memo.\n# Todo status")
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    assert.match(receipt, /Housekeeping complete/)
    assert.equal((await v2Harness.readMemo()).content, "Staged memo.\n# Todo status")
})

test("v2 restart restores the staged draft, keeps the guard active and commits after leave", async (t) => {
    const sessionID = `ses_native_restart_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const entry = { messageID: "msg_native_restart_entry", callID: "call_native_restart_entry" }
    const edit = { messageID: "msg_native_restart_edit", callID: "call_native_restart_edit" }
    const leave = { messageID: "msg_native_restart_leave", callID: "call_native_restart_leave" }
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entry.messageID,
            entry.callID,
            "enter_housekeeping",
            {},
            { status: "running", created: 10 },
        ),
    )
    const first = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await first.execute("enter_housekeeping", {}, entry)
    await first.execute("edit_memo", { action: "append", textItems: ["Restart memo."] }, edit)
    first.appendToolCall(
        edit.messageID,
        edit.callID,
        "edit_memo",
        {
            action: "append",
            textItems: ["Restart memo."],
        },
        { text: "Memo edited.", created: 20 },
    )
    assert.equal((await first.readMemo()).content, "Restart memo.\n# Todo status")

    const second = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: first.getContext(),
    })
    assert.equal((await second.readMemo()).content, "Restart memo.\n# Todo status")
    await assert.rejects(second.guard({ tool: "read" }), /housekeeping/i)

    const receipt = await second.execute("leave_housekeeping", { force: true }, leave)
    assert.match(receipt, /Housekeeping complete/)
    second.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        {
            text: receipt,
            created: 30,
        },
    )

    const third = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: second.getContext(),
    })
    assert.equal((await third.readMemo()).content, "Restart memo.\n# Todo status")
    await third.guard({ tool: "read" })
})

test("v2 concurrent sessions keep their transactions and memos isolated", async (t) => {
    const firstSessionID = `ses_native_isolated_first_${randomUUID()}`
    const secondSessionID = `ses_native_isolated_second_${randomUUID()}`
    const firstHarness = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(firstSessionID),
    })
    const secondHarness = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(secondSessionID),
    })
    const firstEntry = {
        messageID: "msg_native_isolated_first_entry",
        callID: "call_native_isolated_first_entry",
    }
    const secondEntry = {
        messageID: "msg_native_isolated_second_entry",
        callID: "call_native_isolated_second_entry",
    }
    const firstEdit = {
        messageID: "msg_native_isolated_first_edit",
        callID: "call_native_isolated_first_edit",
    }
    const secondEdit = {
        messageID: "msg_native_isolated_second_edit",
        callID: "call_native_isolated_second_edit",
    }
    const firstLeave = {
        messageID: "msg_native_isolated_first_leave",
        callID: "call_native_isolated_first_leave",
    }
    const secondLeave = {
        messageID: "msg_native_isolated_second_leave",
        callID: "call_native_isolated_second_leave",
    }
    const firstContext = toV2History(firstHarness.history)
    firstContext.push(
        v2ToolCallMessage(
            firstSessionID,
            firstEntry.messageID,
            firstEntry.callID,
            "enter_housekeeping",
            {},
            { status: "running", created: 10 },
        ),
    )
    const secondContext = toV2History(secondHarness.history)
    secondContext.push(
        v2ToolCallMessage(
            secondSessionID,
            secondEntry.messageID,
            secondEntry.callID,
            "enter_housekeeping",
            {},
            { status: "running", created: 10 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: firstHarness.root,
        sessionID: firstHarness.sessionID,
        contextMessages: firstContext,
    })
    v2Harness.setContextFor(secondHarness.sessionID, secondContext)
    v2Harness.setSessionInfoFor(firstHarness.sessionID, { id: firstHarness.sessionID })
    v2Harness.setSessionInfoFor(secondHarness.sessionID, { id: secondHarness.sessionID })

    await v2Harness.execute(
        "enter_housekeeping",
        {},
        { ...firstEntry, sessionID: firstHarness.sessionID },
    )
    await v2Harness.execute(
        "enter_housekeeping",
        {},
        { ...secondEntry, sessionID: secondHarness.sessionID },
    )
    await v2Harness.execute(
        "edit_memo",
        { action: "append", textItems: ["First session memo."] },
        { ...firstEdit, sessionID: firstHarness.sessionID },
    )
    await v2Harness.execute(
        "edit_memo",
        { action: "append", textItems: ["Second session memo."] },
        { ...secondEdit, sessionID: secondHarness.sessionID },
    )
    v2Harness.appendToolCall(
        firstEdit.messageID,
        firstEdit.callID,
        "edit_memo",
        {
            action: "append",
            textItems: ["First session memo."],
        },
        { text: "Memo edited.", sessionID: firstHarness.sessionID, created: 20 },
    )
    v2Harness.appendToolCall(
        secondEdit.messageID,
        secondEdit.callID,
        "edit_memo",
        {
            action: "append",
            textItems: ["Second session memo."],
        },
        { text: "Memo edited.", sessionID: secondHarness.sessionID, created: 20 },
    )

    assert.equal(
        (await v2Harness.readMemo({}, { sessionID: firstHarness.sessionID })).content,
        "First session memo.\n# Todo status",
    )
    assert.equal(
        (await v2Harness.readMemo({}, { sessionID: secondHarness.sessionID })).content,
        "Second session memo.\n# Todo status",
    )
    await assert.rejects(
        v2Harness.guard({ tool: "read", sessionID: firstHarness.sessionID }),
        /housekeeping/i,
    )
    await assert.rejects(
        v2Harness.guard({ tool: "read", sessionID: secondHarness.sessionID }),
        /housekeeping/i,
    )

    await v2Harness.execute(
        "leave_housekeeping",
        { force: true },
        { ...firstLeave, sessionID: firstHarness.sessionID },
    )
    await v2Harness.execute(
        "leave_housekeeping",
        { force: true },
        { ...secondLeave, sessionID: secondHarness.sessionID },
    )
    v2Harness.appendToolCall(
        firstLeave.messageID,
        firstLeave.callID,
        "leave_housekeeping",
        { force: true },
        {
            text: "First receipt.",
            sessionID: firstHarness.sessionID,
            created: 30,
        },
    )
    v2Harness.appendToolCall(
        secondLeave.messageID,
        secondLeave.callID,
        "leave_housekeeping",
        { force: true },
        {
            text: "Second receipt.",
            sessionID: secondHarness.sessionID,
            created: 30,
        },
    )

    assert.equal(
        (await v2Harness.readMemo({}, { sessionID: firstHarness.sessionID })).content,
        "First session memo.\n# Todo status",
    )
    assert.equal(
        (await v2Harness.readMemo({}, { sessionID: secondHarness.sessionID })).content,
        "Second session memo.\n# Todo status",
    )
    await v2Harness.guard({ tool: "read", sessionID: firstHarness.sessionID })
    await v2Harness.guard({ tool: "read", sessionID: secondHarness.sessionID })
})

for (const [name, input] of [
    ["enter_housekeeping", {}],
    ["edit_memo", { action: "append", textItems: ["Denied."] }],
    ["read_memo", {}],
    ["leave_housekeeping", { force: true }],
] as const) {
    test(`v2 ${name} asserts its exact permission before history and metadata IO`, async (t) => {
        const sessionID = `ses_native_permission_${name}_${randomUUID()}`
        const h = await createHousekeepingHarness(t, {
            messages: v2FixtureMessages(sessionID),
        })
        if (name === "edit_memo" || name === "leave_housekeeping")
            await h.run(
                "enter_housekeeping",
                {},
                {
                    messageID: `msg_native_permission_seed_${name}`,
                    callID: `call_native_permission_seed_${name}`,
                },
            )
        const v2Harness = await createV2Harness(t, {
            root: h.root,
            sessionID: h.sessionID,
            contextMessages: toV2History(h.history),
            assertError: new Error("permission denied"),
        })
        const messageID = `msg_native_permission_${name}`
        const callID = `call_native_permission_${name}`
        v2Harness.requiredTool(name)

        await assert.rejects(
            v2Harness.execute(name, input, { messageID, callID }),
            /permission|denied/i,
        )
        assert.equal(v2Harness.context.mock.callCount(), 0)
        assert.equal(v2Harness.get.mock.callCount(), 0)
        assert.deepEqual(v2Harness.assertPermission.mock.calls.at(-1)?.arguments[0], {
            sessionID: h.sessionID,
            agent: "assistant",
            action: name,
            resources: ["*"],
            source: { type: "tool", messageID, id: callID },
        })
    })
}

test("v2 DCP compression deny omits every housekeeping tool while keeping the guard", async (t) => {
    const sessionID = `ses_native_denied_housekeeping_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        compressPermission: "deny",
    })

    for (const name of ["enter_housekeeping", "edit_memo", "read_memo", "leave_housekeeping"])
        assert.equal(v2Harness.tool(name), undefined, `${name} must be omitted`)
    assert.ok(v2Harness.toolHook.mock.callCount() > 0, "the guard must remain registered")
    await v2Harness.guard({ tool: "read", input: { filePath: "example.ts" } })
})

for (const [name, input] of [
    ["enter_housekeeping", {}],
    ["edit_memo", { action: "append", textItems: ["Subagent memo."] }],
    ["leave_housekeeping", { force: true }],
] as const) {
    test(`v2 ${name} rejects a disallowed subagent executor`, async (t) => {
        const sessionID = `ses_native_subagent_executor_${name}_${randomUUID()}`
        const h = await createHousekeepingHarness(t, {
            messages: v2FixtureMessages(sessionID),
        })
        if (name === "edit_memo" || name === "leave_housekeeping")
            await h.run(
                "enter_housekeeping",
                {},
                {
                    messageID: `msg_native_subagent_seed_${name}`,
                    callID: `call_native_subagent_seed_${name}`,
                },
            )
        const v2Harness = await createV2Harness(t, {
            root: h.root,
            sessionID: h.sessionID,
            contextMessages: toV2History(h.history),
            sessionInfo: { id: h.sessionID, parentID: "msg_parent_session" },
            allowSubAgents: false,
        })
        v2Harness.requiredTool(name)
        await assert.rejects(
            v2Harness.execute(name, input, {
                messageID: `msg_native_subagent_${name}`,
                callID: `call_native_subagent_${name}`,
            }),
            /subagent|sub-agent|parent/i,
        )
    })
}

test("v2 housekeeping flows work in a subagent session when subagents are allowed", async (t) => {
    const sessionID = `ses_native_allowed_subagent_${randomUUID()}`
    const h = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(sessionID),
        parentID: "msg_parent_session",
    })
    const entry = { messageID: "msg_native_allowed_entry", callID: "call_native_allowed_entry" }
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entry.messageID,
            entry.callID,
            "enter_housekeeping",
            {},
            { status: "running", created: 10 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        sessionInfo: { id: h.sessionID, parentID: "msg_parent_session" },
        allowSubAgents: true,
    })

    await v2Harness.execute("enter_housekeeping", {}, entry)
    await v2Harness.execute(
        "edit_memo",
        { action: "append", textItems: ["Subagent memo."] },
        { messageID: "msg_native_allowed_edit", callID: "call_native_allowed_edit" },
    )
    v2Harness.appendToolCall(
        "msg_native_allowed_edit",
        "call_native_allowed_edit",
        "edit_memo",
        { action: "append", textItems: ["Subagent memo."] },
        { text: "Memo edited.", created: 20 },
    )
    assert.equal((await v2Harness.readMemo()).content, "Subagent memo.\n# Todo status")
    await v2Harness.execute(
        "leave_housekeeping",
        { force: true },
        { messageID: "msg_native_allowed_leave", callID: "call_native_allowed_leave" },
    )
    assert.equal((await v2Harness.readMemo()).content, "Subagent memo.\n# Todo status")
})

test("v2 guard permits ordinary host and MCP tools outside housekeeping and blocks them during", async (t) => {
    const sessionID = `ses_native_guard_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const entry = { messageID: "msg_native_guard_entry", callID: "call_native_guard_entry" }
    const leave = { messageID: "msg_native_guard_leave", callID: "call_native_guard_leave" }
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entry.messageID,
            entry.callID,
            "enter_housekeeping",
            {},
            { status: "running", created: 10 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })

    await v2Harness.guard({ tool: "read", input: { filePath: "example.ts" } })
    await v2Harness.guard({ tool: "mcp__server__inspect", input: { query: "x" } })
    await v2Harness.execute("enter_housekeeping", {}, entry)
    await assert.rejects(
        v2Harness.guard({ tool: "read", input: { filePath: "example.ts" } }),
        /housekeeping/i,
    )
    await assert.rejects(
        v2Harness.guard({ tool: "mcp__server__inspect", input: { query: "x" } }),
        /housekeeping/i,
    )
    await assert.rejects(
        v2Harness.guard({ tool: "functions.read", input: { filePath: "example.ts" } }),
        /housekeeping/i,
    )
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        {
            text: receipt,
            created: 20,
        },
    )
    await v2Harness.guard({ tool: "read", input: { filePath: "example.ts" } })

    const subagentSessionID = `ses_native_guard_subagent_${randomUUID()}`
    const subagentHarness = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(subagentSessionID),
        parentID: "msg_parent_session",
    })
    const subagentV2 = await createV2Harness(t, {
        root: subagentHarness.root,
        sessionID: subagentHarness.sessionID,
        contextMessages: toV2History(subagentHarness.history),
        sessionInfo: { id: subagentHarness.sessionID, parentID: "msg_parent_session" },
        allowSubAgents: false,
    })
    await subagentV2.guard({ tool: "read", input: { filePath: "example.ts" } })
})

test("v2 guard honors exact allowed tool names and the functions prefix policy", async (t) => {
    const sessionID = `ses_native_guard_allowlist_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const entry = {
        messageID: "msg_native_guard_allow_entry",
        callID: "call_native_guard_allow_entry",
    }
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entry.messageID,
            entry.callID,
            "enter_housekeeping",
            {},
            { status: "running", created: 10 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        allowedTools: ["read", "custom_inspect"],
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)

    await v2Harness.guard({ tool: "read", input: { filePath: "example.ts" } })
    await v2Harness.guard({ tool: "custom_inspect" })
    await assert.rejects(v2Harness.guard({ tool: "read_other" }), /housekeeping/i)
    await assert.rejects(v2Harness.guard({ tool: "unknown_tool" }), /housekeeping/i)
    await v2Harness.guard({ tool: "functions.read_memo" })
    await assert.rejects(v2Harness.guard({ tool: "functions.read" }), /housekeeping/i)
    await assert.rejects(v2Harness.guard({ tool: "vendor.compress" }), /housekeeping/i)
    await v2Harness.execute(
        "leave_housekeeping",
        { force: true },
        { messageID: "msg_native_guard_allow_leave", callID: "call_native_guard_allow_leave" },
    )
})

test("v2 guard rejects parallel entry and leave next to siblings outside and nested inside housekeeping", async (t) => {
    const sessionID = `ses_native_guard_parallel_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const entry = {
        messageID: "msg_native_guard_parallel_entry",
        callID: "call_native_guard_parallel_entry",
    }
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entry.messageID,
            entry.callID,
            "enter_housekeeping",
            {},
            { status: "running", created: 10 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    v2Harness.requiredTool("enter_housekeeping")
    v2Harness.requiredTool("leave_housekeeping")
    v2Harness.requireGuard()

    await assert.rejects(
        v2Harness.guard({
            tool: "multi_tool_use.parallel",
            input: {
                tool_uses: [
                    { recipient_name: "enter_housekeeping", parameters: {} },
                    { recipient_name: "read", parameters: { filePath: "example.ts" } },
                ],
            },
        }),
        /parallel|separately/i,
    )
    await v2Harness.execute("enter_housekeeping", {}, entry)
    await assert.rejects(
        v2Harness.guard({
            tool: "multi_tool_use.parallel",
            input: {
                tool_uses: [
                    { recipient_name: "leave_housekeeping", parameters: { force: true } },
                    { recipient_name: "read", parameters: { filePath: "example.ts" } },
                ],
            },
        }),
        /parallel|separately/i,
    )
    await assert.rejects(
        v2Harness.guard({
            tool: "multi_tool_use.parallel",
            input: {
                tool_uses: [
                    {
                        recipient_name: "multi_tool_use.parallel",
                        parameters: {
                            tool_uses: [
                                {
                                    recipient_name: "leave_housekeeping",
                                    parameters: { force: true },
                                },
                                { recipient_name: "read", parameters: { filePath: "example.ts" } },
                            ],
                        },
                    },
                ],
            },
        }),
        /parallel|separately/i,
    )
    await v2Harness.execute(
        "leave_housekeeping",
        { force: true },
        {
            messageID: "msg_native_guard_parallel_leave",
            callID: "call_native_guard_parallel_leave",
        },
    )
})

test("v2 completed transcript projection keeps ordinary work and receipts without interior memo text", async (t) => {
    const sessionID = `ses_native_projection_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const entry = {
        messageID: "msg_native_projection_entry",
        callID: "call_native_projection_entry",
    }
    const edit = { messageID: "msg_native_projection_edit", callID: "call_native_projection_edit" }
    const leave = {
        messageID: "msg_native_projection_leave",
        callID: "call_native_projection_leave",
    }
    const contextMessages = toV2History(h.history)
    contextMessages.push(
        v2ToolCallMessage(
            h.sessionID,
            entry.messageID,
            entry.callID,
            "enter_housekeeping",
            {},
            { status: "running", created: 10 },
        ),
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)
    await v2Harness.execute(
        "edit_memo",
        { action: "append", textItems: ["Interior staged memo text."] },
        edit,
    )
    v2Harness.appendToolCall(
        edit.messageID,
        edit.callID,
        "edit_memo",
        {
            action: "append",
            textItems: ["Interior staged memo text."],
        },
        { text: "Memo edited.", created: 20 },
    )
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        {
            text: receipt,
            created: 30,
        },
    )

    const before = {
        id: "msg_native_projection_before",
        role: "assistant",
        content: [{ type: "text", text: "ordinary work before" }],
    }
    const entryCall = {
        id: entry.messageID,
        role: "assistant",
        content: [
            { type: "text", text: "entry thinking" },
            { type: "tool-call", id: entry.callID, name: "enter_housekeeping", input: {} },
        ],
    }
    const entryResult = {
        role: "tool",
        content: [
            {
                type: "tool-result",
                id: entry.callID,
                result: { type: "text", value: "entry guidance" },
            },
        ],
    }
    const editCall = {
        id: edit.messageID,
        role: "assistant",
        content: [
            { type: "text", text: "interior memo text Interior staged memo text." },
            {
                type: "tool-call",
                id: edit.callID,
                name: "edit_memo",
                input: { action: "append", textItems: ["Interior staged memo text."] },
            },
        ],
    }
    const editResult = {
        role: "tool",
        content: [
            {
                type: "tool-result",
                id: edit.callID,
                result: { type: "text", value: "Memo edited: Interior staged memo text." },
            },
        ],
    }
    const leaveCall = {
        id: leave.messageID,
        role: "assistant",
        content: [
            { type: "text", text: "leave thinking" },
            {
                type: "tool-call",
                id: leave.callID,
                name: "leave_housekeeping",
                input: { force: true },
            },
        ],
    }
    const leaveResult = {
        role: "tool",
        content: [
            {
                type: "tool-result",
                id: leave.callID,
                result: { type: "text", value: "raw leave result" },
            },
        ],
    }
    const after = {
        id: "msg_native_projection_after",
        role: "assistant",
        content: [{ type: "text", text: "ordinary work after" }],
    }
    const request = {
        sessionID: h.sessionID,
        options: {},
        messages: [
            before,
            entryCall,
            entryResult,
            editCall,
            editResult,
            leaveCall,
            leaveResult,
            after,
        ],
    }
    await v2Harness.projectContext(request)

    assert.deepEqual(request.messages[0], before)
    const projectedEntryResult = request.messages.find((message: any) =>
        message.content?.some(
            (part: any) => part.type === "tool-result" && part.id === entry.callID,
        ),
    ) as any
    assert.equal(
        projectedEntryResult.content[0].result.value,
        `1 memo edit. ${HOUSEKEEPING_ENTRY_WITHOUT_COMPRESSION}`,
    )
    assert.equal(
        request.messages.some((message: any) => message.id === edit.messageID),
        false,
    )
    assert.equal(
        request.messages.some((message: any) =>
            message.content?.some(
                (part: any) => part.type === "tool-result" && part.id === edit.callID,
            ),
        ),
        false,
    )
    const projectedLeaveCall = request.messages.find(
        (message: any) => message.id === leave.messageID,
    ) as any
    assert.deepEqual(projectedLeaveCall.content, [leaveCall.content[1]])
    const projectedLeaveResult = request.messages.find((message: any) =>
        message.content?.some(
            (part: any) => part.type === "tool-result" && part.id === leave.callID,
        ),
    ) as any
    assert.equal(projectedLeaveResult.content[0].result.value, receipt)
    assert.deepEqual(request.messages.at(-1), after)
    assert.equal(JSON.stringify(request).includes("Interior staged memo text."), false)
})

function v2RequestFromHistory(history: WithParts[]): V2Message[] {
    const messages: V2Message[] = []
    for (const message of history) {
        if (message.info.role === "user") {
            messages.push({
                id: message.info.id,
                role: "user",
                content: message.parts.flatMap((part) =>
                    part.type === "text" ? [{ type: "text", text: part.text }] : [],
                ),
            })
            continue
        }
        messages.push({
            id: message.info.id,
            role: "assistant",
            content: message.parts.flatMap((part) => {
                if (part.type === "text") return [{ type: "text", text: part.text }]
                if (part.type === "reasoning") return [{ type: "reasoning", text: part.text }]
                if (part.type !== "tool") return []
                return [
                    {
                        type: "tool-call",
                        id: part.callID,
                        name: part.tool,
                        input: part.state.input,
                    },
                ]
            }),
        })
        for (const part of message.parts) {
            if (part.type !== "tool") continue
            messages.push({
                role: "tool",
                content: [
                    {
                        type: "tool-result",
                        id: part.callID,
                        name: part.tool,
                        result:
                            part.state.status === "error"
                                ? { type: "error", value: part.state.error }
                                : { type: "text", value: part.state.output },
                    },
                ],
            })
        }
    }
    return messages
}

test("v2 full host context keeps covered entry and failed-then-forced leave boundaries across episodes", async (t) => {
    const sessionID = `ses_native_boundary_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await h.run(
        "enter_housekeeping",
        {},
        { messageID: "msg_source_2", callID: "call_boundary_entry" },
    )
    await stageBlock(h, "Covered mixed entry summary.", "m0002", "m0002")
    await h.leave()
    h.addText("msg_boundary_after", "Ordinary work after the first episode.", "user")
    await h.run(
        "enter_housekeeping",
        {},
        { messageID: "msg_boundary_memo_entry", callID: "call_boundary_memo_entry" },
    )
    await h.run(
        "edit_memo",
        { action: "append", textItems: ["Later memo."] },
        { messageID: "msg_boundary_memo_edit", callID: "call_boundary_memo_edit" },
    )
    await assert.rejects(h.leave(), /compression plan|leave/i)
    await h.leave({ force: true })

    const aliasesBefore = JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf8"))
        .messageIds.byRawId as Record<string, string>
    const project = async () => {
        const v2Harness = await createV2Harness(t, {
            root: h.root,
            sessionID: h.sessionID,
            contextMessages: toV2History(h.history),
        })
        const request = {
            sessionID: h.sessionID,
            messages: v2RequestFromHistory(h.history),
            options: {},
        }
        await v2Harness.projectContext(request)
        return request.messages
    }
    const messages = await project()

    const callIndex = (id: string) =>
        messages.findIndex((message: any) =>
            message.content.some((part: any) => part.type === "tool-call" && part.id === id),
        )
    const resultIndex = (id: string) =>
        messages.findIndex((message: any) =>
            message.content.some((part: any) => part.type === "tool-result" && part.id === id),
        )
    const resultValue = (id: string) =>
        messages
            .flatMap((message: any) => message.content)
            .find((part: any) => part.type === "tool-result" && part.id === id)?.result?.value

    const completedLeaves = h.history
        .flatMap((message) => message.parts)
        .flatMap((part) =>
            part.type === "tool" &&
            part.tool === "leave_housekeeping" &&
            part.state.status === "completed"
                ? [part.callID]
                : [],
        )
    assert.equal(completedLeaves.length, 2)
    const [firstLeave, secondLeave] = completedLeaves
    const order = [
        callIndex("call_boundary_entry"),
        resultIndex("call_boundary_entry"),
        callIndex(firstLeave!),
        resultIndex(firstLeave!),
        messages.findIndex((message: any) => message.id === "msg_boundary_after"),
        callIndex("call_boundary_memo_entry"),
        resultIndex("call_boundary_memo_entry"),
        callIndex(secondLeave!),
        resultIndex(secondLeave!),
    ]
    assert.ok(order.every((index) => index >= 0))
    assert.ok(order.every((index, position) => position === 0 || index > order[position - 1]!))
    assert.match(String(resultValue("call_boundary_entry")), /Housekeeping finished\./)
    assert.match(String(resultValue("call_boundary_memo_entry")), /Housekeeping finished\./)
    assert.match(String(resultValue(firstLeave!)), /Housekeeping complete:/)
    assert.match(String(resultValue(secondLeave!)), /Housekeeping complete:/)
    const projectedTools = messages.flatMap((message: any) => message.content)
    assert.deepEqual(
        projectedTools.flatMap((part: any) =>
            part.type === "tool-call" && part.name === "leave_housekeeping" ? [part.id] : [],
        ),
        completedLeaves,
    )
    assert.equal(
        projectedTools.filter(
            (part: any) =>
                (part.type === "tool-call" || part.type === "tool-result") &&
                (part.name === "compress" || part.name === "edit_memo"),
        ).length,
        0,
    )

    const content = JSON.stringify(messages)
    assert.doesNotMatch(content, /The parser accepts an empty record\./)
    assert.doesNotMatch(content, /Keep the newline constraint\.|Use the documented parser API\./)
    assert.equal(content.split("Covered mixed entry summary.").length - 1, 1)
    assert.equal(content.split("Later memo.").length - 1, 1)
    const summaryIndex = messages.findIndex((message: any) =>
        message.content.some(
            (part: any) =>
                part.type === "text" && part.text.includes("Covered mixed entry summary."),
        ),
    )
    assert.ok(summaryIndex > messages.findIndex((message: any) => message.id === "msg_source_1"))
    assert.ok(summaryIndex < callIndex("call_boundary_entry"))
    const alias = aliasesBefore.msg_source_2
    assert.ok(alias)
    const ordinaryTag = new RegExp(`<dcp-message-id[^>]*>${alias}</dcp-message-id>`)
    assert.doesNotMatch(String(resultValue("call_boundary_entry")), ordinaryTag)

    const replayMessages = await project()
    assert.deepEqual(replayMessages, messages)
    const aliasesAfter = JSON.parse(await readFile(getSessionFilePath(h.sessionID), "utf8"))
        .messageIds.byRawId as Record<string, string>
    for (const [rawId, ref] of Object.entries(aliasesBefore)) assert.equal(aliasesAfter[rawId], ref)
})

test("v2 system context appends guidance to the last part and preserves its cache and metadata", async (t) => {
    const sessionID = `ses_native_system_append_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    const first = {
        type: "text" as const,
        text: "First system source",
        cache: { read: true },
        metadata: { source: "instructions" },
    }
    const last = {
        type: "text" as const,
        text: "Last system source",
        cache: { write: ["base"] },
        metadata: { source: "agent", detail: { level: 2 } },
    }
    const firstSource = structuredClone(first)
    const lastSource = structuredClone(last)
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [first, last],
        messages: [],
        options: {},
    }

    await v2Harness.projectContext(request)

    assert.equal(request.system.length, 2)
    assert.deepEqual(request.system[0], firstSource)
    assert.deepEqual(last, lastSource)
    assert.notEqual(request.system[1], last)
    assert.equal(request.system[1].type, "text")
    assert.deepEqual(request.system[1].cache, lastSource.cache)
    assert.deepEqual(request.system[1].metadata, lastSource.metadata)
    assert.ok(request.system[1].text.startsWith(lastSource.text))
    assert.match(request.system[1].text, /context-constrained environment/)
    assert.ok(v2Harness.context.mock.callCount() > 0)
    for (const call of v2Harness.context.mock.calls)
        assert.deepEqual(call.arguments[0], { sessionID: h.sessionID })
    assert.ok(v2Harness.get.mock.callCount() > 0)
    for (const call of v2Harness.get.mock.calls)
        assert.deepEqual(call.arguments[0], { sessionID: h.sessionID })
    assert.deepEqual(v2Harness.getAgent.mock.calls.at(-1)?.arguments[0], {
        agentID: "assistant",
    })
    assert.equal(v2Harness.assertPermission.mock.callCount(), 0)
})

test("v2 system context fills an empty system array with guidance", async (t) => {
    const sessionID = `ses_native_system_empty_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [] as Array<{ type: "text"; text: string; cache?: unknown; metadata?: unknown }>,
        messages: [],
        options: {},
    }

    await v2Harness.projectContext(request)

    assert.equal(request.system.length, 1)
    assert.equal(request.system[0]?.type, "text")
    assert.match(request.system[0]?.text ?? "", /context-constrained environment/)
    assert.equal("cache" in (request.system[0] ?? {}), false)
    assert.equal("metadata" in (request.system[0] ?? {}), false)
})

test("v2 DCP deny suppresses guidance while keeping tag cleanup and stops", async (t) => {
    const sessionID = `ses_native_system_dcp_deny_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        compressPermission: "deny",
    })
    const system = [
        {
            type: "text" as const,
            text: "Host system",
            cache: { read: true },
            metadata: { source: "host" },
        },
    ]
    const source = structuredClone(system)
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system,
        messages: [
            {
                id: "msg_native_system_deny_forged",
                role: "assistant",
                content: [{ type: "text", text: "Done<dcp-message-id>m0001</dcp-message-id>." }],
            },
        ],
        options: {},
    }

    await v2Harness.projectContext(request)

    assert.deepEqual(request.system, source)
    assert.deepEqual(request.messages[0]?.content, [{ type: "text", text: "Done." }])
    assert.ok(request.options.stop?.some((stop) => stop.startsWith("<dcp-")))
})

test("v2 agent deny suppresses guidance after reading the agent rule", async (t) => {
    const sessionID = `ses_native_system_agent_deny_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        agentRules: [{ action: "compress", resource: "*", effect: "deny" }],
    })
    const system = [{ type: "text" as const, text: "Host system" }]
    const source = structuredClone(system)
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system,
        messages: [],
        options: {},
    }

    await v2Harness.projectContext(request)

    assert.deepEqual(request.system, source)
    assert.deepEqual(v2Harness.getAgent.mock.calls.at(-1)?.arguments[0], {
        agentID: "assistant",
    })
})

test("v2 session deny overrides an earlier agent allow for guidance", async (t) => {
    const sessionID = `ses_native_system_session_deny_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        sessionInfo: {
            id: h.sessionID,
            permissions: [{ action: "compress", resource: "*", effect: "deny" }],
        },
        agentRules: [{ action: "compress", resource: "*", effect: "allow" }],
    })
    const system = [{ type: "text" as const, text: "Host system" }]
    const source = structuredClone(system)
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system,
        messages: [],
        options: {},
    }

    await v2Harness.projectContext(request)

    assert.deepEqual(request.system, source)
    assert.deepEqual(v2Harness.getAgent.mock.calls.at(-1)?.arguments[0], {
        agentID: "assistant",
    })
    assert.ok(v2Harness.get.mock.callCount() > 0)
})

test("v2 later wildcard allow overrides an earlier session deny for guidance", async (t) => {
    const sessionID = `ses_native_system_wildcard_allow_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        sessionInfo: {
            id: h.sessionID,
            permissions: [
                { action: "compress", resource: "install", effect: "deny" },
                { action: "compress", resource: "*", effect: "allow" },
            ],
        },
    })
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [],
        options: {},
    }

    await v2Harness.projectContext(request)

    assert.equal(request.system.length, 1)
    assert.match(request.system[0]?.text ?? "", /context-constrained environment/)
})

test("v2 resource-specific later allow keeps guidance after an earlier wildcard deny", async (t) => {
    const sessionID = `ses_native_system_resource_allow_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        sessionInfo: {
            id: h.sessionID,
            permissions: [
                { action: "compress", resource: "*", effect: "deny" },
                { action: "compress", resource: "install", effect: "allow" },
            ],
        },
    })
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [],
        options: {},
    }

    await v2Harness.projectContext(request)

    assert.equal(request.system.length, 1)
    assert.match(request.system[0]?.text ?? "", /context-constrained environment/)
})

test("v2 ask permission yields guidance without calling permission.assert", async (t) => {
    const sessionID = `ses_native_system_ask_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        compressPermission: "ask",
    })
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [],
        options: {},
    }

    await v2Harness.projectContext(request)

    assert.equal(request.system.length, 1)
    assert.match(request.system[0]?.text ?? "", /context-constrained environment/)
    assert.equal(v2Harness.assertPermission.mock.callCount(), 0)
})

test("v2 guidance skips all four internal agent signatures", async (t) => {
    const sessionID = `ses_native_system_internal_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })

    for (const signature of [
        "You are a title generator",
        "You are a helpful AI assistant tasked with summarizing conversations",
        "You are an anchored context summarization assistant for coding sessions",
        "Summarize what was done in this conversation",
    ]) {
        const system = [{ type: "text" as const, text: `${signature} for this request.` }]
        const source = structuredClone(system)
        const request = {
            sessionID: h.sessionID,
            agent: "assistant",
            model: { providerID: "test", id: "test" },
            system,
            messages: [],
            options: {},
        }

        await v2Harness.projectContext(request)

        assert.deepEqual(request.system, source, signature)
    }
})

test("v2 subagent suppression and allowed subagent rendering follow the configured policy", async (t) => {
    const sessionID = `ses_native_system_subagent_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const sessionInfo = { id: h.sessionID, parentID: "msg_parent_session" }

    const disabled = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        sessionInfo,
        allowSubAgents: false,
    })
    const disabledSystem = [{ type: "text" as const, text: "Host system" }]
    const disabledSource = structuredClone(disabledSystem)
    const disabledRequest = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: disabledSystem,
        messages: [],
        options: {},
    }

    await disabled.projectContext(disabledRequest)
    assert.deepEqual(disabledRequest.system, disabledSource)

    const allowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        sessionInfo,
        allowSubAgents: true,
    })
    const allowedRequest = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [],
        options: {},
    }

    await allowed.projectContext(allowedRequest)

    const text = allowedRequest.system.map((part) => part.text).join("\n")
    assert.match(text, /context-constrained environment/)
    assert.match(text, /You are operating in a subagent environment/)
    assert.equal(text.includes("Manual mode is enabled."), false)
})

test("v2 configured initial manual mode renders the manual extension", async (t) => {
    const sessionID = `ses_native_system_manual_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        manualModeEnabled: true,
    })
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [],
        options: {},
    }

    await v2Harness.projectContext(request)

    const text = request.system.map((part) => part.text).join("\n")
    assert.match(text, /context-constrained environment/)
    assert.match(text, /Manual mode is enabled/)
})

test("v2 system context propagates metadata read errors", async (t) => {
    const sessionID = `ses_native_system_metadata_error_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        getError: new Error("v2 session metadata read failed"),
    })
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [],
        options: {},
    }

    await assert.rejects(v2Harness.projectContext(request), /metadata/i)
})

test("v2 system context propagates history read errors", async (t) => {
    const sessionID = `ses_native_system_history_error_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        contextError: new Error("v2 history read failed"),
    })
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [],
        options: {},
    }

    await assert.rejects(v2Harness.projectContext(request), /history/i)
})

test("v2 system context propagates agent read errors", async (t) => {
    const sessionID = `ses_native_system_agent_error_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        agentError: new Error("v2 agent read failed"),
    })
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [],
        options: {},
    }

    await assert.rejects(v2Harness.projectContext(request), /agent/i)
})

test("v2 context injects the committed memo at index zero before request messages", async (t) => {
    const sessionID = `ses_native_memo_context_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await seedCommittedMemo(h, {
        action: "append",
        topics: [
            {
                topicTitle: "Plan",
                textItems: ["Keep parser boundary."],
                topics: [{ topicTitle: "Nested", textItems: ["Use documented API."] }],
            },
        ],
    })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    const user = {
        id: "msg_memo_user",
        role: "user",
        content: [{ type: "text", text: "Investigate the parser boundary." }],
        metadata: { source: "user-prompt" },
    }
    const assistant = {
        id: "msg_memo_assistant",
        role: "assistant",
        content: [
            { type: "text", text: "Checking the parser." },
            {
                type: "tool-call",
                id: "call_memo_read",
                name: "read",
                input: { path: "src/parser.ts" },
                metadata: { sequence: 4 },
            },
        ],
        metadata: { source: "assistant-turn" },
    }
    const tool = {
        role: "tool",
        content: [
            {
                type: "tool-result",
                id: "call_memo_read",
                result: { type: "text", value: "export const parser = true" },
                metadata: { truncated: false },
            },
        ],
        metadata: { source: "tool-turn" },
    }
    const messages = [user, assistant, tool]
    const sources = structuredClone(messages)
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages,
        options: {},
    }

    await v2Harness.projectContext(request)

    assert.deepEqual(request.messages[0], {
        id: "msg_dcp_memo",
        role: "user",
        content: [
            {
                type: "text",
                text: "[Memo]\n# Plan\nKeep parser boundary.\n## Nested\nUse documented API.",
            },
        ],
    })
    assert.equal(request.messages.length, sources.length + 1)
    for (const [index, source] of sources.entries())
        assert.equal(request.messages[index + 1], messages[index], `message ${index} identity`)
    assert.deepEqual(messages, sources)
    assert.equal(request.messages[2], assistant)
    assert.equal(request.messages[3], tool)
    assert.deepEqual((request.messages[2] as any).content[1], sources[1].content[1])
    assert.deepEqual((request.messages[3] as any).content[0], sources[2].content[0])
})

test("v2 context skips memo injection without a nonempty request user message", async (t) => {
    const sessionID = `ses_native_memo_no_user_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await seedCommittedMemo(h, { action: "append", textItems: ["Persisted memo."] })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    const assistant = {
        id: "msg_memo_no_user_assistant",
        role: "assistant",
        content: [{ type: "text", text: "No user turn yet." }],
    }
    const withoutUser = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [assistant],
        options: {},
    }

    await v2Harness.projectContext(withoutUser)
    assert.deepEqual(withoutUser.messages, [assistant])

    const emptyUser = {
        id: "msg_memo_empty_user",
        role: "user",
        content: [],
    }
    const withEmptyUser = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [emptyUser],
        options: {},
    }

    await v2Harness.projectContext(withEmptyUser)
    assert.deepEqual(withEmptyUser.messages, [emptyUser])
})

test("v2 context skips memo injection when the committed memo is empty", async (t) => {
    const sessionID = `ses_native_memo_empty_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    const messages = [
        {
            id: "msg_memo_empty_assistant",
            role: "assistant",
            content: [{ type: "text", text: "Ordinary work." }],
        },
        {
            id: "msg_memo_empty_prompt",
            role: "user",
            content: [{ type: "text", text: "Continue." }],
        },
    ]
    const sources = structuredClone(messages)
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages,
        options: {},
    }

    await v2Harness.projectContext(request)

    assert.deepEqual(request.messages, sources)
    assert.equal(request.messages.length, 2)
})

test("v2 context injects only the committed memo while read_memo returns the staged memo", async (t) => {
    const sessionID = `ses_native_memo_staged_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedCompressedMemoFixture(h)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    assert.ok(v2Harness.tool("read_memo"))
    assert.equal((await v2Harness.readMemo()).content, "Committed memo.\nStaged memo.")
    const user = {
        id: "msg_memo_staged_user",
        role: "user",
        content: [{ type: "text", text: "Continue after compression." }],
    }
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [user],
        options: {},
    }

    await v2Harness.projectContext(request)

    assert.deepEqual(request.messages[0], {
        id: "msg_dcp_memo",
        role: "user",
        content: [{ type: "text", text: "[Memo]\nCommitted memo." }],
    })
    assert.equal(request.messages.length, 2)
    assert.equal(request.messages[1], user)
    const text = JSON.stringify(request.messages)
    assert.equal(text.includes("Committed memo."), true)
    assert.equal(text.includes("Staged memo."), false)
})

test("v2 context injects each session's committed memo in one setup", async (t) => {
    const firstID = `ses_native_memo_first_${randomUUID()}`
    const first = await createHousekeepingHarness(t, { messages: v2FixtureMessages(firstID) })
    await seedCommittedMemo(first, { action: "append", textItems: ["First session memo."] })
    const secondID = `ses_native_memo_second_${randomUUID()}`
    const second = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(secondID),
    })
    await seedCommittedMemo(second, { action: "append", textItems: ["Second session memo."] })
    const v2Harness = await createV2Harness(t, {
        root: first.root,
        sessionID: first.sessionID,
        contextMessages: toV2History(first.history),
    })
    v2Harness.setContextFor(second.sessionID, toV2History(second.history))
    v2Harness.setSessionInfoFor(second.sessionID, { id: second.sessionID })
    const firstUser = {
        id: "msg_memo_first_user",
        role: "user",
        content: [{ type: "text", text: "First request." }],
    }
    const secondUser = {
        id: "msg_memo_second_user",
        role: "user",
        content: [{ type: "text", text: "Second request." }],
    }
    const firstRequest = {
        sessionID: first.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [firstUser],
        options: {},
    }
    const secondRequest = {
        sessionID: second.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [secondUser],
        options: {},
    }

    await v2Harness.projectContext(firstRequest)
    await v2Harness.projectContext(secondRequest)

    assert.deepEqual(firstRequest.messages[0], {
        id: "msg_dcp_memo",
        role: "user",
        content: [{ type: "text", text: "[Memo]\nFirst session memo." }],
    })
    assert.deepEqual(secondRequest.messages[0], {
        id: "msg_dcp_memo",
        role: "user",
        content: [{ type: "text", text: "[Memo]\nSecond session memo." }],
    })
    assert.equal(firstRequest.messages[1], firstUser)
    assert.equal(secondRequest.messages[1], secondUser)
    assert.equal(JSON.stringify(firstRequest.messages).includes("Second session memo."), false)
    assert.equal(JSON.stringify(secondRequest.messages).includes("First session memo."), false)
})

test("v2 context repeated projection replaces its own memo injection without duplicates", async (t) => {
    const sessionID = `ses_native_memo_repeat_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await seedCommittedMemo(h, { action: "append", textItems: ["Repeated memo."] })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    const user = {
        id: "msg_memo_repeat_user",
        role: "user",
        content: [{ type: "text", text: "Repeat this request." }],
    }
    const assistant = {
        id: "msg_memo_repeat_assistant",
        role: "assistant",
        content: [
            { type: "text", text: "Repeat answer." },
            { type: "tool-call", id: "call_repeat", name: "read", input: { path: "a.ts" } },
        ],
    }
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [user, assistant],
        options: {},
    }

    await v2Harness.projectContext(request)
    await v2Harness.projectContext(request)

    const memos = request.messages.filter((message: any) => message.id === "msg_dcp_memo")
    assert.equal(memos.length, 1)
    assert.deepEqual(memos[0], {
        id: "msg_dcp_memo",
        role: "user",
        content: [{ type: "text", text: "[Memo]\nRepeated memo." }],
    })
    assert.equal(request.messages.length, 3)
    assert.equal(request.messages[1], user)
    assert.equal(request.messages[2], assistant)
    assert.deepEqual((request.messages[2] as any).content[1], assistant.content[1])
})

test("v2 context keeps the committed memo under DCP compression deny", async (t) => {
    const sessionID = `ses_native_memo_deny_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await seedCommittedMemo(h, { action: "append", textItems: ["Denied but remembered."] })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        compressPermission: "deny",
    })
    const user = {
        id: "msg_memo_deny_user",
        role: "user",
        content: [{ type: "text", text: "Continue despite deny." }],
    }
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [user],
        options: {},
    }

    await v2Harness.projectContext(request)

    assert.deepEqual(request.messages[0], {
        id: "msg_dcp_memo",
        role: "user",
        content: [{ type: "text", text: "[Memo]\nDenied but remembered." }],
    })
    assert.equal(request.messages[1], user)
    assert.deepEqual(request.system, [{ type: "text", text: "Host system" }])
})

test("v2 context keeps the committed memo under internal agent signatures", async (t) => {
    const sessionID = `ses_native_memo_internal_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await seedCommittedMemo(h, { action: "append", textItems: ["Internal memo."] })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    const user = {
        id: "msg_memo_internal_user",
        role: "user",
        content: [{ type: "text", text: "Internal request." }],
    }

    for (const signature of [
        "You are a title generator",
        "You are a helpful AI assistant tasked with summarizing conversations",
        "You are an anchored context summarization assistant for coding sessions",
        "Summarize what was done in this conversation",
    ]) {
        const request = {
            sessionID: h.sessionID,
            agent: "assistant",
            model: { providerID: "test", id: "test" },
            system: [{ type: "text" as const, text: `${signature} for this request.` }],
            messages: [user],
            options: {},
        }

        await v2Harness.projectContext(request)

        assert.deepEqual(
            request.messages[0],
            {
                id: "msg_dcp_memo",
                role: "user",
                content: [{ type: "text", text: "[Memo]\nInternal memo." }],
            },
            signature,
        )
        assert.equal(request.messages[1], user)
        assert.equal(request.system.length, 1)
        assert.equal(request.system[0]?.text, `${signature} for this request.`)
    }
})

test("v2 context injects trusted memo markup after cleaning forged request markup", async (t) => {
    const sessionID = `ses_native_memo_markup_${randomUUID()}`
    const openTag = "<dcp-" + "message-id>"
    const closeTag = "</" + "dcp-" + "message-id>"
    const trustedTag = `${openTag}trusted-memo${closeTag}`
    const forgedTag = `${openTag}forged-memo${closeTag}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await seedCommittedMemo(h, {
        action: "append",
        textItems: [`Keep ${trustedTag}`],
    })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    const forged = {
        id: "msg_memo_markup_forged",
        role: "assistant",
        content: [
            { type: "text", text: `Done${forgedTag}.` },
            {
                type: "tool-result",
                id: "call_memo_markup",
                result: { type: "text", value: `Result${forgedTag}.` },
            },
        ],
        metadata: { source: "forged-turn" },
    }
    const user = {
        id: "msg_memo_markup_user",
        role: "user",
        content: [{ type: "text", text: "Continue after cleanup." }],
    }
    const request = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [user, forged],
        options: {},
    }

    await v2Harness.projectContext(request)

    assert.deepEqual(request.messages[0], {
        id: "msg_dcp_memo",
        role: "user",
        content: [{ type: "text", text: `[Memo]\nKeep ${trustedTag}` }],
    })
    const cleaned = request.messages[2] as any
    assert.equal(cleaned.id, forged.id)
    assert.deepEqual(cleaned.content[0], { type: "text", text: "Done." })
    assert.deepEqual(cleaned.content[1], {
        type: "tool-result",
        id: "call_memo_markup",
        result: { type: "text", value: "Result." },
    })
    assert.deepEqual(cleaned.metadata, { source: "forged-turn" })
    assert.equal(request.messages[0].content[0].text.includes(trustedTag), true)
})

test("v2 context memo injection follows the allowed subagent policy", async (t) => {
    const sessionID = `ses_native_memo_subagent_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await seedCommittedMemo(h, { action: "append", textItems: ["Subagent memo."] })
    const sessionInfo = { id: h.sessionID, parentID: "msg_parent_session" }
    const user = {
        id: "msg_memo_subagent_user",
        role: "user",
        content: [{ type: "text", text: "Subagent request." }],
    }
    const disabled = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        sessionInfo,
        allowSubAgents: false,
    })
    const disabledRequest = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [user],
        options: {},
    }

    await disabled.projectContext(disabledRequest)
    assert.deepEqual(disabledRequest.messages, [user])

    const allowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
        sessionInfo,
        allowSubAgents: true,
    })
    const allowedRequest = {
        sessionID: h.sessionID,
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        system: [{ type: "text" as const, text: "Host system" }],
        messages: [user],
        options: {},
    }

    await allowed.projectContext(allowedRequest)

    assert.deepEqual(allowedRequest.messages[0], {
        id: "msg_dcp_memo",
        role: "user",
        content: [{ type: "text", text: "[Memo]\nSubagent memo." }],
    })
    assert.equal(allowedRequest.messages[1], user)
    assert.match(
        allowedRequest.system.map((part) => part.text).join("\n"),
        /You are operating in a subagent environment/,
    )
})

test("v2 fetch_summary_versions registers a v2 schema and returns the stripped original summary", async (t) => {
    const sessionID = `ses_native_versions_register_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h)
    const persisted = await persistedBlock(h.sessionID)
    assert.match(String(persisted?.summary), /\[Compressed conversation section\]/)
    assert.match(String(persisted?.summary), /<dcp-message-id/)

    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    const definition = v2Harness.requiredTool("fetch_summary_versions")
    assert.equal(definition.input?.type, "object")
    assert.equal(definition.input?.additionalProperties, false)
    assert.deepEqual(definition.input?.required, ["blockId"])
    assert.equal(definition.input?.properties?.blockId?.type, "number")
    assert.equal(definition.input?.properties?.version?.type, "number")
    assert.equal(definition.input?.required?.includes("version"), false)
    assert.equal(definition.options?.codemode, false)
    assert.match(definition.description, /Fetch all summary versions for a compressed block/)
    assert.match(definition.description, /THE FORMAT/)

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.equal(typeof listing, "string")
    assert.match(listing, /Block #1 — Parser/)
    assert.match(listing, /Status: active/)
    assert.match(listing, /Active version: v1 \(original\)/)
    assert.match(listing, /1 version\(s\) available/)
    assert.match(listing, /v1 \(original\): Original parser findings\./)
    assert.equal(listing.includes("[Compressed conversation section]"), false)
    assert.equal(listing.includes("<dcp-message-id"), false)

    assert.equal(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 1 }),
        "Block #1 — Parser\nv1 (original):\n\nOriginal parser findings.",
    )
})

test("v2 fetch_summary_versions lists committed rewrites and fetches explicit versions", async (t) => {
    const sessionID = `ses_native_versions_committed_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original parser findings.",
        committedRewrites: ["First parser rewrite.", "Second parser rewrite."],
    })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Active version: v3 \(rewrite\)/)
    assert.match(listing, /3 version\(s\) available/)
    assert.match(listing, /v1 \(original\): Original parser findings\./)
    assert.match(listing, /v2 \(rewrite\): First parser rewrite\./)
    assert.match(listing, /v3 \(rewrite\): Second parser rewrite\.\s+← active/)
    assert.equal(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 1 }),
        "Block #1 — Parser\nv1 (original):\n\nOriginal parser findings.",
    )
    assert.equal(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 2 }),
        "Block #1 — Parser\nv2 (rewrite):\n\nFirst parser rewrite.",
    )
    assert.equal(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 3 }),
        "Block #1 — Parser\nv3 (rewrite):\n\nSecond parser rewrite.",
    )
})

test("v2 fetch_summary_versions reads the staged rewrite and pending buffer without publishing", async (t) => {
    const sessionID = `ses_native_versions_staged_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original parser findings.",
        stagedRewrite: "Staged parser rewrite.",
        stagedAppend: " Appended detail.",
    })
    const before = await persistedBlock(h.sessionID)
    assert.equal(before?.activeVersionIndex, 1)
    assert.deepEqual(before?.summaryVersions, [])
    assert.equal(before?.pendingEditBuffer, undefined)

    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    const first = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(first, /Active version: v2 \(rewrite\)/)
    assert.match(first, /2 version\(s\) available/)
    assert.match(first, /v1 \(original\): Original parser findings\./)
    assert.match(first, /v2 \(rewrite\): Staged parser rewrite\.\s+← active/)
    assert.match(first, /Pending edit buffer \(\d+ chars\):/)
    assert.match(first, /Staged parser rewrite\. Appended detail\./)
    assert.match(first, /pending changes remain staged/)
    assert.equal(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 2 }),
        "Block #1 — Parser\nv2 (rewrite):\n\nStaged parser rewrite.",
    )

    const second = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.equal(second, first)
    assert.doesNotMatch(second, /3 version\(s\) available/)
    assert.match(second, /Pending edit buffer/)

    const after = await persistedBlock(h.sessionID)
    assert.equal(after?.activeVersionIndex, 1)
    assert.deepEqual(after?.summaryVersions, [])
    assert.equal(after?.pendingEditBuffer, undefined)
})

test("v2 fetch_summary_versions rejects missing blocks and invalid versions", async (t) => {
    const sessionID = `ses_native_versions_errors_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })

    await assert.rejects(
        v2Harness.execute("fetch_summary_versions", { blockId: 999 }),
        /Block 999 not found/,
    )
    for (const version of [0, -1, 99]) {
        await assert.rejects(
            v2Harness.execute("fetch_summary_versions", { blockId: 1, version }),
            new RegExp(`Version ${version} not found for block 1\\.`),
        )
    }
})

test("v2 fetch_summary_versions keeps two persisted sessions isolated in one setup", async (t) => {
    const firstSessionID = `ses_native_versions_isolated_first_${randomUUID()}`
    const first = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(firstSessionID),
    })
    const firstContext = await seedVersionedSummaryFixture(first, {
        original: "First original findings.",
        committedRewrites: ["First rewrite."],
    })
    const secondSessionID = `ses_native_versions_isolated_second_${randomUUID()}`
    const second = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(secondSessionID),
    })
    const secondContext = await seedVersionedSummaryFixture(second, {
        original: "Second original findings.",
        committedRewrites: ["Second rewrite."],
    })
    const v2Harness = await createV2Harness(t, {
        root: first.root,
        sessionID: first.sessionID,
        contextMessages: firstContext,
    })
    v2Harness.setContextFor(second.sessionID, secondContext)
    v2Harness.setSessionInfoFor(first.sessionID, { id: first.sessionID })
    v2Harness.setSessionInfoFor(second.sessionID, { id: second.sessionID })

    const firstListing = await v2Harness.execute(
        "fetch_summary_versions",
        { blockId: 1 },
        { sessionID: first.sessionID },
    )
    const secondListing = await v2Harness.execute(
        "fetch_summary_versions",
        { blockId: 1 },
        { sessionID: second.sessionID },
    )
    assert.match(firstListing, /First original findings\./)
    assert.match(firstListing, /First rewrite\./)
    assert.equal(firstListing.includes("Second"), false)
    assert.match(secondListing, /Second original findings\./)
    assert.match(secondListing, /Second rewrite\./)
    assert.equal(secondListing.includes("First"), false)
    assert.equal(
        await v2Harness.execute(
            "fetch_summary_versions",
            { blockId: 1, version: 2 },
            { sessionID: first.sessionID },
        ),
        "Block #1 — Parser\nv2 (rewrite):\n\nFirst rewrite.",
    )
    assert.equal(
        await v2Harness.execute(
            "fetch_summary_versions",
            { blockId: 1, version: 2 },
            { sessionID: second.sessionID },
        ),
        "Block #1 — Parser\nv2 (rewrite):\n\nSecond rewrite.",
    )
})

test("v2 fetch_summary_versions asserts permission before any session read", async (t) => {
    const sessionID = `ses_native_versions_permission_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        assertError: new Error("permission denied"),
    })
    const messageID = "msg_native_versions_permission"
    const callID = "call_native_versions_permission"
    v2Harness.requiredTool("fetch_summary_versions")

    let returned: unknown
    await assert.rejects(async () => {
        returned = await v2Harness.execute(
            "fetch_summary_versions",
            { blockId: 1 },
            { messageID, callID },
        )
    }, /permission|denied/i)
    assert.equal(returned, undefined)
    assert.equal(v2Harness.context.mock.callCount(), 0)
    assert.equal(v2Harness.get.mock.callCount(), 0)
    assert.deepEqual(v2Harness.assertPermission.mock.calls.at(-1)?.arguments[0], {
        sessionID: h.sessionID,
        agent: "assistant",
        action: "fetch_summary_versions",
        resources: ["*"],
        source: { type: "tool", messageID, id: callID },
    })
})

test("v2 fetch_summary_versions propagates history and metadata read failures", async (t) => {
    const sessionID = `ses_native_versions_failures_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h)

    const historyFailure = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        contextError: new Error("v2 history read failed"),
    })
    assert.ok(historyFailure.tool("fetch_summary_versions"))
    await assert.rejects(
        historyFailure.execute("fetch_summary_versions", { blockId: 1 }),
        /history/i,
    )

    const metadataFailure = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        getError: new Error("v2 session metadata read failed"),
    })
    assert.ok(metadataFailure.tool("fetch_summary_versions"))
    await assert.rejects(
        metadataFailure.execute("fetch_summary_versions", { blockId: 1 }),
        /metadata/i,
    )
})

test("v2 fetch_summary_versions follows the subagent policy", async (t) => {
    const sessionID = `ses_native_versions_subagent_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h)
    const sessionInfo = { id: h.sessionID, parentID: "msg_parent_session" }

    const disallowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        sessionInfo,
        allowSubAgents: false,
    })
    assert.ok(disallowed.tool("fetch_summary_versions"))
    await assert.rejects(
        disallowed.execute("fetch_summary_versions", { blockId: 1 }),
        /subagent|sub-agent|parent/i,
    )

    const allowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        sessionInfo,
        allowSubAgents: true,
    })
    assert.ok(allowed.tool("fetch_summary_versions"))
    assert.match(
        await allowed.execute("fetch_summary_versions", { blockId: 1 }),
        /Original parser findings\./,
    )
})

test("v2 fetch_summary_versions is omitted by DCP deny and disabled setup", async (t) => {
    const sessionID = `ses_native_versions_omitted_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h)

    const denied = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        compressPermission: "deny",
    })
    assert.equal(denied.tool("fetch_summary_versions"), undefined)

    const disabled = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        enabled: false,
    })
    assert.equal(disabled.tool("fetch_summary_versions"), undefined)
    assert.deepEqual(disabled.definitions, [])
})

function pushV2RunningCall(
    messages: V2Message[],
    sessionID: string,
    messageID: string,
    callID: string,
    name: string,
    input: Record<string, unknown> = {},
    created = 10,
): void {
    messages.push(
        v2ToolCallMessage(sessionID, messageID, callID, name, input, {
            status: "running",
            created,
        }),
    )
}

test("v2 append_summary registers a v2 schema and stages text over the original summary", async (t) => {
    const sessionID = `ses_native_append_register_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original parser findings.",
    })
    const entry = { messageID: "msg_native_append_entry", callID: "call_native_append_entry" }
    pushV2RunningCall(
        contextMessages,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const before = await persistedBlock(h.sessionID)
    assert.equal(before?.activeVersionIndex, 1)
    assert.deepEqual(before?.summaryVersions, [])

    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    const definition = v2Harness.requiredTool("append_summary")
    assert.equal(definition.input?.type, "object")
    assert.equal(definition.input?.additionalProperties, false)
    assert.equal(definition.input?.required?.length, 2)
    assert.ok(definition.input?.required?.includes("blockId"))
    assert.ok(definition.input?.required?.includes("text"))
    assert.equal(definition.input?.properties?.blockId?.type, "number")
    assert.equal(definition.input?.properties?.text?.type, "string")
    assert.equal(definition.options?.codemode, false)
    assert.match(definition.description, /Append text to a block's summary editing buffer/)
    assert.match(definition.description, /THE FORMAT/)

    await v2Harness.execute("enter_housekeeping", {}, entry)
    const append = {
        messageID: "msg_native_append_stage",
        callID: "call_native_append_stage",
    }
    const result = await v2Harness.execute(
        "append_summary",
        { blockId: 1, text: " Added detail." },
        append,
    )
    assert.match(result, /Appended to summary for block 1/)
    assert.match(result, /staged/)
    v2Harness.appendToolCall(
        append.messageID,
        append.callID,
        "append_summary",
        { blockId: 1, text: " Added detail." },
        { text: result, created: 20 },
    )

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Pending edit buffer/)
    assert.match(listing, /Original parser findings\. Added detail\./)
    assert.match(listing, /1 version\(s\) available/)

    const after = await persistedBlock(h.sessionID)
    assert.equal(after?.activeVersionIndex, 1)
    assert.deepEqual(after?.summaryVersions, [])
    assert.equal(after?.pendingEditBuffer, undefined)
})

test("v2 append_summary accumulates successive appends into one pending buffer", async (t) => {
    const sessionID = `ses_native_append_accumulate_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original parser findings.",
    })
    const entry = {
        messageID: "msg_native_append_accumulate_entry",
        callID: "call_native_append_accumulate_entry",
    }
    pushV2RunningCall(
        contextMessages,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)

    const first = {
        messageID: "msg_native_append_accumulate_first",
        callID: "call_native_append_accumulate_first",
    }
    const firstResult = await v2Harness.execute(
        "append_summary",
        { blockId: 1, text: " First." },
        first,
    )
    v2Harness.appendToolCall(
        first.messageID,
        first.callID,
        "append_summary",
        { blockId: 1, text: " First." },
        { text: firstResult, created: 20 },
    )
    const second = {
        messageID: "msg_native_append_accumulate_second",
        callID: "call_native_append_accumulate_second",
    }
    const secondResult = await v2Harness.execute(
        "append_summary",
        { blockId: 1, text: " Second." },
        second,
    )
    v2Harness.appendToolCall(
        second.messageID,
        second.callID,
        "append_summary",
        { blockId: 1, text: " Second." },
        { text: secondResult, created: 30 },
    )

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Original parser findings\. First\. Second\./)
    assert.match(listing, /1 version\(s\) available/)
})

test("v2 append_summary retries the same message and call once, including a fresh v2 setup", async (t) => {
    const sessionID = `ses_native_append_retry_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original parser findings.",
    })
    const entry = {
        messageID: "msg_native_append_retry_entry",
        callID: "call_native_append_retry_entry",
    }
    pushV2RunningCall(
        contextMessages,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)

    const append = {
        messageID: "msg_native_append_retry_call",
        callID: "call_native_append_retry_call",
    }
    const input = { blockId: 1, text: " Retry-safe detail." }
    const firstResult = await v2Harness.execute("append_summary", input, append)
    v2Harness.appendToolCall(append.messageID, append.callID, "append_summary", input, {
        text: firstResult,
        created: 20,
    })
    const before = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(before, /Original parser findings\. Retry-safe detail\./)

    assert.equal(await v2Harness.execute("append_summary", input, append), firstResult)
    assert.equal(await v2Harness.execute("fetch_summary_versions", { blockId: 1 }), before)

    const fresh = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: v2Harness.getContext(),
    })
    assert.equal(await fresh.execute("append_summary", input, append), firstResult)
    assert.equal(await fresh.execute("fetch_summary_versions", { blockId: 1 }), before)

    const after = await persistedBlock(h.sessionID)
    assert.equal(after?.activeVersionIndex, 1)
    assert.deepEqual(after?.summaryVersions, [])
})

test("v2 append_summary applies the same text again from a different call", async (t) => {
    const sessionID = `ses_native_append_distinct_call_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original parser findings.",
    })
    const entry = {
        messageID: "msg_native_append_distinct_entry",
        callID: "call_native_append_distinct_entry",
    }
    pushV2RunningCall(
        contextMessages,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)

    for (const [index, callID] of [
        "call_native_append_repeat_first",
        "call_native_append_repeat_second",
    ].entries()) {
        const messageID = `msg_native_append_repeat_${index}`
        const input = { blockId: 1, text: " Repeated detail." }
        const result = await v2Harness.execute("append_summary", input, { messageID, callID })
        v2Harness.appendToolCall(messageID, callID, "append_summary", input, {
            text: result,
            created: 20 + index,
        })
    }

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Original parser findings\. Repeated detail\. Repeated detail\./)
})

test("v2 forced leave commits one version from the staged append and a fresh setup sees it committed", async (t) => {
    const sessionID = `ses_native_append_leave_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original parser findings.",
    })
    const entry = {
        messageID: "msg_native_append_leave_entry",
        callID: "call_native_append_leave_entry",
    }
    pushV2RunningCall(
        contextMessages,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)

    const append = {
        messageID: "msg_native_append_leave_append",
        callID: "call_native_append_leave_append",
    }
    const appendInput = { blockId: 1, text: " Added detail." }
    const appendResult = await v2Harness.execute("append_summary", appendInput, append)
    v2Harness.appendToolCall(append.messageID, append.callID, "append_summary", appendInput, {
        text: appendResult,
        created: 20,
    })
    const before = await persistedBlock(h.sessionID)
    assert.equal(before?.activeVersionIndex, 1)
    assert.deepEqual(before?.summaryVersions, [])

    const leave = {
        messageID: "msg_native_append_leave_leave",
        callID: "call_native_append_leave_leave",
    }
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    assert.match(receipt, /Housekeeping complete/)
    assert.match(receipt, /b1 v2/)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        { text: receipt, created: 30 },
    )

    const committed = await persistedBlock(h.sessionID)
    assert.equal(committed?.activeVersionIndex, 2)
    assert.deepEqual(committed?.summaryVersions, ["Original parser findings. Added detail."])
    assert.equal(committed?.pendingEditBuffer, undefined)

    const fresh = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: v2Harness.getContext(),
    })
    const listing = await fresh.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Active version: v2 \(rewrite\)/)
    assert.match(listing, /2 version\(s\) available/)
    assert.match(listing, /Original parser findings\. Added detail\./)
    assert.doesNotMatch(listing, /Pending edit buffer/)
    assert.equal(
        await fresh.execute("fetch_summary_versions", { blockId: 1, version: 2 }),
        "Block #1 — Parser\nv2 (rewrite):\n\nOriginal parser findings. Added detail.",
    )
})

test("v2 append_summary requires an active housekeeping transaction", async (t) => {
    const sessionID = `ses_native_append_no_entry_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original parser findings.",
    })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })

    await assert.rejects(
        v2Harness.execute(
            "append_summary",
            { blockId: 1, text: " No entry." },
            { messageID: "msg_native_append_no_entry", callID: "call_native_append_no_entry" },
        ),
        /enter_housekeeping|before making/i,
    )
    const persisted = await persistedBlock(h.sessionID)
    assert.equal(persisted?.activeVersionIndex, 1)
    assert.deepEqual(persisted?.summaryVersions, [])
})

test("v2 append_summary rejects a missing block without corrupting the staged buffer", async (t) => {
    const sessionID = `ses_native_append_missing_block_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original parser findings.",
    })
    const entry = {
        messageID: "msg_native_append_missing_entry",
        callID: "call_native_append_missing_entry",
    }
    pushV2RunningCall(
        contextMessages,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)

    const append = {
        messageID: "msg_native_append_missing_retained",
        callID: "call_native_append_missing_retained",
    }
    const input = { blockId: 1, text: " Retained detail." }
    const result = await v2Harness.execute("append_summary", input, append)
    v2Harness.appendToolCall(append.messageID, append.callID, "append_summary", input, {
        text: result,
        created: 20,
    })

    await assert.rejects(
        v2Harness.execute(
            "append_summary",
            { blockId: 999, text: " Wrong block." },
            {
                messageID: "msg_native_append_missing_block",
                callID: "call_native_append_missing_block",
            },
        ),
        /Block 999 not found/,
    )
    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Original parser findings\. Retained detail\./)
    assert.doesNotMatch(listing, /Wrong block\./)

    const leave = {
        messageID: "msg_native_append_missing_leave",
        callID: "call_native_append_missing_leave",
    }
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        { text: receipt, created: 30 },
    )
    const committed = await persistedBlock(h.sessionID)
    assert.equal(committed?.activeVersionIndex, 2)
    assert.deepEqual(committed?.summaryVersions, ["Original parser findings. Retained detail."])
})

test("v2 append_summary accepts empty text and preserves the current summary text", async (t) => {
    const sessionID = `ses_native_append_empty_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original parser findings.",
    })
    const entry = {
        messageID: "msg_native_append_empty_entry",
        callID: "call_native_append_empty_entry",
    }
    pushV2RunningCall(
        contextMessages,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)

    const append = {
        messageID: "msg_native_append_empty_append",
        callID: "call_native_append_empty_append",
    }
    const input = { blockId: 1, text: "" }
    const result = await v2Harness.execute("append_summary", input, append)
    assert.match(result, /Appended to summary for block 1/)
    v2Harness.appendToolCall(append.messageID, append.callID, "append_summary", input, {
        text: result,
        created: 20,
    })

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Pending edit buffer/)
    assert.match(listing, /Original parser findings\./)
    assert.doesNotMatch(listing, /Added/)

    const leave = {
        messageID: "msg_native_append_empty_leave",
        callID: "call_native_append_empty_leave",
    }
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        { text: receipt, created: 30 },
    )
    const committed = await persistedBlock(h.sessionID)
    assert.equal(committed?.activeVersionIndex, 2)
    assert.deepEqual(committed?.summaryVersions, ["Original parser findings."])
})

test("v2 append_summary keeps two sessions' staged buffers isolated in one setup", async (t) => {
    const firstSessionID = `ses_native_append_isolated_first_${randomUUID()}`
    const first = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(firstSessionID),
    })
    const firstContext = await seedVersionedSummaryFixture(first, {
        original: "First original findings.",
    })
    const secondSessionID = `ses_native_append_isolated_second_${randomUUID()}`
    const second = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(secondSessionID),
    })
    const secondContext = await seedVersionedSummaryFixture(second, {
        original: "Second original findings.",
    })
    const firstEntry = {
        messageID: "msg_native_append_isolated_first_entry",
        callID: "call_native_append_isolated_first_entry",
    }
    const secondEntry = {
        messageID: "msg_native_append_isolated_second_entry",
        callID: "call_native_append_isolated_second_entry",
    }
    pushV2RunningCall(
        firstContext,
        first.sessionID,
        firstEntry.messageID,
        firstEntry.callID,
        "enter_housekeeping",
    )
    pushV2RunningCall(
        secondContext,
        second.sessionID,
        secondEntry.messageID,
        secondEntry.callID,
        "enter_housekeeping",
    )

    const v2Harness = await createV2Harness(t, {
        root: first.root,
        sessionID: first.sessionID,
        contextMessages: firstContext,
    })
    v2Harness.setContextFor(second.sessionID, secondContext)
    v2Harness.setSessionInfoFor(first.sessionID, { id: first.sessionID })
    v2Harness.setSessionInfoFor(second.sessionID, { id: second.sessionID })

    await v2Harness.execute("enter_housekeeping", {}, firstEntry)
    await v2Harness.execute(
        "enter_housekeeping",
        {},
        { ...secondEntry, sessionID: second.sessionID },
    )
    const firstAppend = {
        messageID: "msg_native_append_isolated_first_append",
        callID: "call_native_append_isolated_first_append",
    }
    const firstInput = { blockId: 1, text: " First appended detail." }
    const firstResult = await v2Harness.execute("append_summary", firstInput, firstAppend)
    v2Harness.appendToolCall(
        firstAppend.messageID,
        firstAppend.callID,
        "append_summary",
        firstInput,
        { text: firstResult, created: 20 },
    )
    const secondAppend = {
        messageID: "msg_native_append_isolated_second_append",
        callID: "call_native_append_isolated_second_append",
    }
    const secondInput = { blockId: 1, text: " Second appended detail." }
    const secondResult = await v2Harness.execute("append_summary", secondInput, {
        ...secondAppend,
        sessionID: second.sessionID,
    })
    v2Harness.appendToolCall(
        secondAppend.messageID,
        secondAppend.callID,
        "append_summary",
        secondInput,
        { sessionID: second.sessionID, text: secondResult, created: 20 },
    )

    const firstListing = await v2Harness.execute(
        "fetch_summary_versions",
        { blockId: 1 },
        { sessionID: first.sessionID },
    )
    const secondListing = await v2Harness.execute(
        "fetch_summary_versions",
        { blockId: 1 },
        { sessionID: second.sessionID },
    )
    assert.match(firstListing, /First original findings\. First appended detail\./)
    assert.equal(firstListing.includes("Second"), false)
    assert.match(secondListing, /Second original findings\. Second appended detail\./)
    assert.equal(secondListing.includes("First"), false)
})

test("v2 append_summary asserts permission before any session read and reports its v2 source", async (t) => {
    const sessionID = `ses_native_append_permission_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original parser findings.",
    })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        assertError: new Error("permission denied"),
    })
    const messageID = "msg_native_append_permission"
    const callID = "call_native_append_permission"
    v2Harness.requiredTool("append_summary")

    let returned: unknown
    await assert.rejects(async () => {
        returned = await v2Harness.execute(
            "append_summary",
            { blockId: 1, text: " Denied detail." },
            { messageID, callID },
        )
    }, /permission|denied/i)
    assert.equal(returned, undefined)
    assert.equal(v2Harness.context.mock.callCount(), 0)
    assert.equal(v2Harness.get.mock.callCount(), 0)
    assert.deepEqual(v2Harness.assertPermission.mock.calls.at(-1)?.arguments[0], {
        sessionID: h.sessionID,
        agent: "assistant",
        action: "append_summary",
        resources: ["*"],
        source: { type: "tool", messageID, id: callID },
    })
})

test("v2 append_summary propagates history and metadata read failures", async (t) => {
    const sessionID = `ses_native_append_failures_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original parser findings.",
    })

    const historyFailure = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        contextError: new Error("v2 history read failed"),
    })
    assert.ok(historyFailure.tool("append_summary"))
    await assert.rejects(
        historyFailure.execute("append_summary", { blockId: 1, text: " Detail." }),
        /history/i,
    )

    const metadataFailure = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        getError: new Error("v2 session metadata read failed"),
    })
    assert.ok(metadataFailure.tool("append_summary"))
    await assert.rejects(
        metadataFailure.execute("append_summary", { blockId: 1, text: " Detail." }),
        /metadata/i,
    )
})

test("v2 append_summary follows the subagent policy", async (t) => {
    const sessionID = `ses_native_append_subagent_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original parser findings.",
    })
    const sessionInfo = { id: h.sessionID, parentID: "msg_parent_session" }

    const disallowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        sessionInfo,
        allowSubAgents: false,
    })
    assert.ok(disallowed.tool("append_summary"))
    await assert.rejects(
        disallowed.execute("append_summary", { blockId: 1, text: " Denied detail." }),
        /subagent|sub-agent|parent/i,
    )

    const entry = {
        messageID: "msg_native_append_subagent_entry",
        callID: "call_native_append_subagent_entry",
    }
    pushV2RunningCall(
        contextMessages,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const allowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        sessionInfo,
        allowSubAgents: true,
    })
    await allowed.execute("enter_housekeeping", {}, entry)
    const append = {
        messageID: "msg_native_append_subagent_append",
        callID: "call_native_append_subagent_append",
    }
    const input = { blockId: 1, text: " Allowed detail." }
    const result = await allowed.execute("append_summary", input, append)
    allowed.appendToolCall(append.messageID, append.callID, "append_summary", input, {
        text: result,
        created: 20,
    })
    assert.match(
        await allowed.execute("fetch_summary_versions", { blockId: 1 }),
        /Original parser findings\. Allowed detail\./,
    )
})

test("v2 append_summary is omitted by DCP deny and disabled setup", async (t) => {
    const sessionID = `ses_native_append_omitted_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: "Original parser findings.",
    })

    const denied = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        compressPermission: "deny",
    })
    assert.equal(denied.tool("append_summary"), undefined)

    const disabled = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        enabled: false,
    })
    assert.equal(disabled.tool("append_summary"), undefined)
    assert.deepEqual(disabled.definitions, [])
})

async function seedV2EditCommittedBlock(
    t: TestContext,
    options: { original?: string; committedRewrites?: string[] } = {},
) {
    const sessionID = `ses_native_edit_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, options)
    return { h, contextMessages }
}

async function enterV2EditTransaction(
    t: TestContext,
    h: Awaited<ReturnType<typeof createHousekeepingHarness>>,
    contextMessages: V2Message[],
    options: Pick<V2HarnessOptions, "sessionInfo" | "allowSubAgents"> = {},
) {
    const suffix = nextV2FixtureSuffix()
    const entry = {
        messageID: `msg_native_edit_entry_${suffix}`,
        callID: `call_native_edit_entry_${suffix}`,
    }
    pushV2RunningCall(
        contextMessages,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        ...options,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)
    return { v2Harness, entry }
}

async function recordV2ToolResult(
    v2Harness: Awaited<ReturnType<typeof createV2Harness>>,
    name:
        | "edit_summary"
        | "append_summary"
        | "rewrite_summary"
        | "toggle_summary_version"
        | "expand_block",
    input: Record<string, unknown>,
    identity: { messageID: string; callID: string; sessionID?: string; created?: number },
): Promise<string> {
    const result = await v2Harness.execute(name, input, identity)
    v2Harness.appendToolCall(identity.messageID, identity.callID, name, input, {
        ...(identity.sessionID === undefined ? {} : { sessionID: identity.sessionID }),
        text: result,
        created: identity.created ?? 20,
    })
    return result
}

test("v2 edit_summary registers a v2 schema and stages an edited summary", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)
    const { v2Harness } = await enterV2EditTransaction(t, h, contextMessages)
    const definition = v2Harness.requiredTool("edit_summary")
    assert.equal(definition.input?.type, "object")
    assert.equal(definition.input?.additionalProperties, false)
    assert.equal(definition.input?.required?.length, 3)
    assert.ok(definition.input?.required?.includes("blockId"))
    assert.ok(definition.input?.required?.includes("oldString"))
    assert.ok(definition.input?.required?.includes("newString"))
    assert.equal(definition.input?.required?.includes("replaceAll"), false)
    assert.equal(definition.input?.properties?.blockId?.type, "number")
    assert.equal(definition.input?.properties?.oldString?.type, "string")
    assert.equal(definition.input?.properties?.newString?.type, "string")
    assert.equal(definition.input?.properties?.replaceAll?.type, "boolean")
    assert.equal(definition.options?.codemode, false)
    assert.match(definition.description, /Replace text in a block's summary editing buffer/)
    assert.match(definition.description, /THE FORMAT/)

    const edit = {
        messageID: "msg_native_edit_register",
        callID: "call_native_edit_register",
    }
    const result = await recordV2ToolResult(
        v2Harness,
        "edit_summary",
        { blockId: 1, oldString: "parser", newString: "Lexer" },
        edit,
    )
    assert.match(result, /Edited summary for block 1/)
    assert.match(result, /staged/)

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Pending edit buffer/)
    assert.match(listing, /Original Lexer findings\./)

    const before = await persistedBlock(h.sessionID)
    assert.equal(before?.activeVersionIndex, 1)
    assert.deepEqual(before?.summaryVersions, [])
})

for (const replaceAll of [undefined, false]) {
    const label = replaceAll === undefined ? "omitted" : "false"
    test(`v2 edit_summary replaces only the first occurrence when replaceAll is ${label}`, async (t) => {
        const { h, contextMessages } = await seedV2EditCommittedBlock(t)
        const { v2Harness } = await enterV2EditTransaction(t, h, contextMessages)
        await recordV2ToolResult(
            v2Harness,
            "append_summary",
            { blockId: 1, text: " Alpha Alpha tail." },
            {
                messageID: `msg_native_edit_first_append_${label}`,
                callID: `call_native_edit_first_append_${label}`,
            },
        )
        const input =
            replaceAll === undefined
                ? { blockId: 1, oldString: "Alpha", newString: "Beta" }
                : { blockId: 1, oldString: "Alpha", newString: "Beta", replaceAll }
        await recordV2ToolResult(v2Harness, "edit_summary", input, {
            messageID: `msg_native_edit_first_edit_${label}`,
            callID: `call_native_edit_first_edit_${label}`,
        })

        const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
        assert.match(listing, /Original parser findings\. Beta Alpha tail\./)
        assert.doesNotMatch(listing, /Beta Beta tail\./)
    })
}

test("v2 edit_summary replaces every occurrence when replaceAll is true", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)
    const { v2Harness } = await enterV2EditTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "append_summary",
        { blockId: 1, text: " Alpha Alpha tail." },
        {
            messageID: "msg_native_edit_all_append",
            callID: "call_native_edit_all_append",
        },
    )
    await recordV2ToolResult(
        v2Harness,
        "edit_summary",
        { blockId: 1, oldString: "Alpha", newString: "Beta", replaceAll: true },
        {
            messageID: "msg_native_edit_all_edit",
            callID: "call_native_edit_all_edit",
        },
    )

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Original parser findings\. Beta Beta tail\./)
    assert.doesNotMatch(listing, /Beta Alpha tail\./)
})

test("v2 edit_summary edits a buffer produced by an earlier append and edit", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)
    const { v2Harness } = await enterV2EditTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "append_summary",
        { blockId: 1, text: " Red Red tail." },
        {
            messageID: "msg_native_edit_chain_append",
            callID: "call_native_edit_chain_append",
        },
    )
    await recordV2ToolResult(
        v2Harness,
        "edit_summary",
        { blockId: 1, oldString: "Red", newString: "Green", replaceAll: false },
        {
            messageID: "msg_native_edit_chain_first",
            callID: "call_native_edit_chain_first",
            created: 20,
        },
    )
    await recordV2ToolResult(
        v2Harness,
        "edit_summary",
        { blockId: 1, oldString: "Red", newString: "Blue", replaceAll: false },
        {
            messageID: "msg_native_edit_chain_second",
            callID: "call_native_edit_chain_second",
            created: 30,
        },
    )

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Original parser findings\. Green Blue tail\./)

    const leave = {
        messageID: "msg_native_edit_chain_leave",
        callID: "call_native_edit_chain_leave",
    }
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    assert.match(receipt, /b1 v2/)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        { text: receipt, created: 40 },
    )

    const committed = await persistedBlock(h.sessionID)
    assert.equal(committed?.activeVersionIndex, 2)
    assert.deepEqual(committed?.summaryVersions, ["Original parser findings. Green Blue tail."])
})

test("v2 edit_summary retries the same message and call once, including a fresh v2 setup", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)
    const { v2Harness } = await enterV2EditTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "append_summary",
        { blockId: 1, text: " Token Token detail." },
        {
            messageID: "msg_native_edit_retry_append",
            callID: "call_native_edit_retry_append",
        },
    )
    const edit = {
        messageID: "msg_native_edit_retry_call",
        callID: "call_native_edit_retry_call",
    }
    const input = { blockId: 1, oldString: "Token", newString: "Mark" }
    const firstResult = await recordV2ToolResult(v2Harness, "edit_summary", input, edit)
    const before = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(before, /Original parser findings\. Mark Token detail\./)

    assert.equal(await v2Harness.execute("edit_summary", input, edit), firstResult)
    assert.equal(await v2Harness.execute("fetch_summary_versions", { blockId: 1 }), before)

    const fresh = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: v2Harness.getContext(),
    })
    assert.equal(await fresh.execute("edit_summary", input, edit), firstResult)
    assert.equal(await fresh.execute("fetch_summary_versions", { blockId: 1 }), before)
    assert.doesNotMatch(before, /Mark Mark detail\./)

    const after = await persistedBlock(h.sessionID)
    assert.equal(after?.activeVersionIndex, 1)
    assert.deepEqual(after?.summaryVersions, [])
})

test("v2 edit_summary applies a distinct call again while the source text still matches", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)
    const { v2Harness } = await enterV2EditTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "append_summary",
        { blockId: 1, text: " Token Token detail." },
        {
            messageID: "msg_native_edit_repeat_append",
            callID: "call_native_edit_repeat_append",
        },
    )
    for (const [index, callID] of [
        "call_native_edit_repeat_first",
        "call_native_edit_repeat_second",
    ].entries()) {
        await recordV2ToolResult(
            v2Harness,
            "edit_summary",
            { blockId: 1, oldString: "Token", newString: "Mark" },
            { messageID: `msg_native_edit_repeat_${index}`, callID, created: 20 + index },
        )
    }

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Original parser findings\. Mark Mark detail\./)
})

test("v2 edit_summary leaves committed versions unchanged until a forced leave publishes one combined version", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t, {
        original: "Original parser findings.",
        committedRewrites: ["First parser rewrite."],
    })
    const { v2Harness } = await enterV2EditTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "append_summary",
        { blockId: 1, text: " Alpha Alpha tail." },
        {
            messageID: "msg_native_edit_leave_append",
            callID: "call_native_edit_leave_append",
        },
    )
    await recordV2ToolResult(
        v2Harness,
        "edit_summary",
        { blockId: 1, oldString: "Alpha", newString: "Beta", replaceAll: true },
        {
            messageID: "msg_native_edit_leave_edit",
            callID: "call_native_edit_leave_edit",
        },
    )

    const staged = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(staged, /Active version: v2 \(rewrite\)/)
    assert.match(staged, /2 version\(s\) available/)
    assert.match(staged, /Pending edit buffer/)
    assert.match(staged, /First parser rewrite\. Beta Beta tail\./)

    const before = await persistedBlock(h.sessionID)
    assert.equal(before?.activeVersionIndex, 2)
    assert.deepEqual(before?.summaryVersions, ["First parser rewrite."])
    assert.equal(before?.pendingEditBuffer, undefined)
    assert.equal(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 1 }),
        "Block #1 — Parser\nv1 (original):\n\nOriginal parser findings.",
    )
    assert.equal(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 2 }),
        "Block #1 — Parser\nv2 (rewrite):\n\nFirst parser rewrite.",
    )

    const leave = {
        messageID: "msg_native_edit_leave_leave",
        callID: "call_native_edit_leave_leave",
    }
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    assert.match(receipt, /b1 v3/)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        { text: receipt, created: 40 },
    )

    const committed = await persistedBlock(h.sessionID)
    assert.equal(committed?.activeVersionIndex, 3)
    assert.deepEqual(committed?.summaryVersions, [
        "First parser rewrite.",
        "First parser rewrite. Beta Beta tail.",
    ])
    assert.equal(committed?.pendingEditBuffer, undefined)

    const fresh = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: v2Harness.getContext(),
    })
    const listing = await fresh.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Active version: v3 \(rewrite\)/)
    assert.match(listing, /3 version\(s\) available/)
    assert.doesNotMatch(listing, /Pending edit buffer/)
    assert.equal(
        await fresh.execute("fetch_summary_versions", { blockId: 1, version: 3 }),
        "Block #1 — Parser\nv3 (rewrite):\n\nFirst parser rewrite. Beta Beta tail.",
    )
})

test("v2 edit_summary requires an active housekeeping transaction", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })

    await assert.rejects(
        v2Harness.execute(
            "edit_summary",
            { blockId: 1, oldString: "Parser", newString: "Lexer" },
            { messageID: "msg_native_edit_no_entry", callID: "call_native_edit_no_entry" },
        ),
        /enter_housekeeping|before making/i,
    )
    const persisted = await persistedBlock(h.sessionID)
    assert.equal(persisted?.activeVersionIndex, 1)
    assert.deepEqual(persisted?.summaryVersions, [])
})

test("v2 edit_summary rejects a missing block without corrupting the staged buffer", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)
    const { v2Harness } = await enterV2EditTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "append_summary",
        { blockId: 1, text: " Retained detail." },
        {
            messageID: "msg_native_edit_missing_retained",
            callID: "call_native_edit_missing_retained",
        },
    )

    await assert.rejects(
        v2Harness.execute(
            "edit_summary",
            { blockId: 999, oldString: "Retained", newString: "Wrong" },
            {
                messageID: "msg_native_edit_missing_block",
                callID: "call_native_edit_missing_block",
            },
        ),
        /Block 999 not found/,
    )
    const retained = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(retained, /Original parser findings\. Retained detail\./)
    assert.doesNotMatch(retained, /Wrong/)

    await recordV2ToolResult(
        v2Harness,
        "edit_summary",
        { blockId: 1, oldString: "Retained", newString: "Kept" },
        {
            messageID: "msg_native_edit_missing_valid",
            callID: "call_native_edit_missing_valid",
        },
    )
    const after = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(after, /Original parser findings\. Kept detail\./)
})

test("v2 edit_summary rejects matching old and new strings without discarding the pending buffer", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)
    const { v2Harness } = await enterV2EditTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "append_summary",
        { blockId: 1, text: " Retained detail." },
        {
            messageID: "msg_native_edit_identical_retained",
            callID: "call_native_edit_identical_retained",
        },
    )

    await assert.rejects(
        v2Harness.execute(
            "edit_summary",
            { blockId: 1, oldString: "Retained", newString: "Retained", replaceAll: false },
            {
                messageID: "msg_native_edit_identical_call",
                callID: "call_native_edit_identical_call",
            },
        ),
        /differ/,
    )
    const retained = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(retained, /Original parser findings\. Retained detail\./)

    await recordV2ToolResult(
        v2Harness,
        "edit_summary",
        { blockId: 1, oldString: "parser", newString: "Syntax", replaceAll: false },
        {
            messageID: "msg_native_edit_identical_valid",
            callID: "call_native_edit_identical_valid",
        },
    )
    const after = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(after, /Original Syntax findings\. Retained detail\./)
})

test("v2 edit_summary rejects absent old strings in both replacement modes without discarding the pending buffer", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)
    const { v2Harness } = await enterV2EditTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "append_summary",
        { blockId: 1, text: " Retained detail." },
        {
            messageID: "msg_native_edit_absent_retained",
            callID: "call_native_edit_absent_retained",
        },
    )

    for (const replaceAll of [false, true]) {
        await assert.rejects(
            v2Harness.execute(
                "edit_summary",
                {
                    blockId: 1,
                    oldString: "Absent",
                    newString: "Replacement",
                    replaceAll,
                },
                {
                    messageID: `msg_native_edit_absent_${replaceAll}`,
                    callID: `call_native_edit_absent_${replaceAll}`,
                },
            ),
            /Old string not found/,
        )
        const retained = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
        assert.match(retained, /Original parser findings\. Retained detail\./)
        assert.doesNotMatch(retained, /Replacement/)
    }

    await recordV2ToolResult(
        v2Harness,
        "edit_summary",
        { blockId: 1, oldString: "Retained", newString: "Kept", replaceAll: false },
        {
            messageID: "msg_native_edit_absent_valid",
            callID: "call_native_edit_absent_valid",
        },
    )
    const after = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(after, /Original parser findings\. Kept detail\./)
})

test("v2 edit_summary preserves the legacy empty oldString prefix insertion", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)
    const { v2Harness } = await enterV2EditTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "append_summary",
        { blockId: 1, text: " tail." },
        {
            messageID: "msg_native_edit_empty_prefix_append",
            callID: "call_native_edit_empty_prefix_append",
        },
    )
    await recordV2ToolResult(
        v2Harness,
        "edit_summary",
        { blockId: 1, oldString: "", newString: "PRE" },
        {
            messageID: "msg_native_edit_empty_prefix_edit",
            callID: "call_native_edit_empty_prefix_edit",
        },
    )

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /PREOriginal parser findings\. tail\./)
})

test("v2 edit_summary follows split and join for empty oldString when replaceAll is true", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)
    const { v2Harness } = await enterV2EditTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "append_summary",
        { blockId: 1, text: " tail." },
        {
            messageID: "msg_native_edit_empty_split_append",
            callID: "call_native_edit_empty_split_append",
        },
    )
    await recordV2ToolResult(
        v2Harness,
        "edit_summary",
        { blockId: 1, oldString: "", newString: "-", replaceAll: true },
        {
            messageID: "msg_native_edit_empty_split_edit",
            callID: "call_native_edit_empty_split_edit",
        },
    )

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /O-r-i-g-i-n-a-l- -p-a-r-s-e-r- -f-i-n-d-i-n-g-s-\.- -t-a-i-l-\./)
})

test("v2 edit_summary keeps two sessions' staged buffers isolated in one setup", async (t) => {
    const firstSessionID = `ses_native_edit_isolated_first_${randomUUID()}`
    const first = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(firstSessionID),
    })
    const firstContext = await seedVersionedSummaryFixture(first, {
        original: "First original findings.",
    })
    const secondSessionID = `ses_native_edit_isolated_second_${randomUUID()}`
    const second = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(secondSessionID),
    })
    const secondContext = await seedVersionedSummaryFixture(second, {
        original: "Second original findings.",
    })
    const firstEntry = {
        messageID: "msg_native_edit_isolated_first_entry",
        callID: "call_native_edit_isolated_first_entry",
    }
    const secondEntry = {
        messageID: "msg_native_edit_isolated_second_entry",
        callID: "call_native_edit_isolated_second_entry",
    }
    pushV2RunningCall(
        firstContext,
        first.sessionID,
        firstEntry.messageID,
        firstEntry.callID,
        "enter_housekeeping",
    )
    pushV2RunningCall(
        secondContext,
        second.sessionID,
        secondEntry.messageID,
        secondEntry.callID,
        "enter_housekeeping",
    )

    const v2Harness = await createV2Harness(t, {
        root: first.root,
        sessionID: first.sessionID,
        contextMessages: firstContext,
    })
    v2Harness.setContextFor(second.sessionID, secondContext)
    v2Harness.setSessionInfoFor(first.sessionID, { id: first.sessionID })
    v2Harness.setSessionInfoFor(second.sessionID, { id: second.sessionID })

    await v2Harness.execute("enter_housekeeping", {}, firstEntry)
    await v2Harness.execute(
        "enter_housekeeping",
        {},
        {
            ...secondEntry,
            sessionID: second.sessionID,
        },
    )
    await recordV2ToolResult(
        v2Harness,
        "edit_summary",
        { blockId: 1, oldString: "First", newString: "One", replaceAll: false },
        {
            messageID: "msg_native_edit_isolated_first_edit",
            callID: "call_native_edit_isolated_first_edit",
        },
    )
    await recordV2ToolResult(
        v2Harness,
        "edit_summary",
        { blockId: 1, oldString: "Second", newString: "Two", replaceAll: false },
        {
            messageID: "msg_native_edit_isolated_second_edit",
            callID: "call_native_edit_isolated_second_edit",
            sessionID: second.sessionID,
        },
    )

    const firstListing = await v2Harness.execute(
        "fetch_summary_versions",
        { blockId: 1 },
        { sessionID: first.sessionID },
    )
    const secondListing = await v2Harness.execute(
        "fetch_summary_versions",
        { blockId: 1 },
        { sessionID: second.sessionID },
    )
    assert.match(firstListing, /One original findings\./)
    assert.equal(firstListing.includes("Two"), false)
    assert.match(secondListing, /Two original findings\./)
    assert.equal(secondListing.includes("One"), false)
})

test("v2 edit_summary asserts permission before any session read and reports its v2 source", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        assertError: new Error("permission denied"),
    })
    const messageID = "msg_native_edit_permission"
    const callID = "call_native_edit_permission"
    v2Harness.requiredTool("edit_summary")

    let returned: unknown
    await assert.rejects(async () => {
        returned = await v2Harness.execute(
            "edit_summary",
            { blockId: 1, oldString: "Parser", newString: "Lexer" },
            { messageID, callID },
        )
    }, /permission|denied/i)
    assert.equal(returned, undefined)
    assert.equal(v2Harness.context.mock.callCount(), 0)
    assert.equal(v2Harness.get.mock.callCount(), 0)
    assert.deepEqual(v2Harness.assertPermission.mock.calls.at(-1)?.arguments[0], {
        sessionID: h.sessionID,
        agent: "assistant",
        action: "edit_summary",
        resources: ["*"],
        source: { type: "tool", messageID, id: callID },
    })
})

test("v2 edit_summary propagates history and metadata read failures", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)

    const historyFailure = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        contextError: new Error("v2 history read failed"),
    })
    assert.ok(historyFailure.tool("edit_summary"))
    await assert.rejects(
        historyFailure.execute("edit_summary", {
            blockId: 1,
            oldString: "Parser",
            newString: "Lexer",
        }),
        /history/i,
    )

    const metadataFailure = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        getError: new Error("v2 session metadata read failed"),
    })
    assert.ok(metadataFailure.tool("edit_summary"))
    await assert.rejects(
        metadataFailure.execute("edit_summary", {
            blockId: 1,
            oldString: "Parser",
            newString: "Lexer",
        }),
        /metadata/i,
    )
})

test("v2 edit_summary follows the subagent policy", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)
    const sessionInfo = { id: h.sessionID, parentID: "msg_parent_session" }

    const disallowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        sessionInfo,
        allowSubAgents: false,
    })
    assert.ok(disallowed.tool("edit_summary"))
    await assert.rejects(
        disallowed.execute("edit_summary", {
            blockId: 1,
            oldString: "Parser",
            newString: "Lexer",
        }),
        /subagent|sub-agent|parent/i,
    )

    const { v2Harness } = await enterV2EditTransaction(t, h, contextMessages, {
        sessionInfo,
        allowSubAgents: true,
    })
    await recordV2ToolResult(
        v2Harness,
        "edit_summary",
        { blockId: 1, oldString: "Original", newString: "Allowed", replaceAll: false },
        {
            messageID: "msg_native_edit_subagent_edit",
            callID: "call_native_edit_subagent_edit",
        },
    )
    assert.match(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1 }),
        /Allowed parser findings\./,
    )
})

test("v2 edit_summary is omitted by DCP deny and disabled setup", async (t) => {
    const { h, contextMessages } = await seedV2EditCommittedBlock(t)

    const allowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    assert.ok(allowed.tool("edit_summary"))

    const denied = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        compressPermission: "deny",
    })
    assert.equal(denied.tool("edit_summary"), undefined)

    const disabled = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        enabled: false,
    })
    assert.equal(disabled.tool("edit_summary"), undefined)
    assert.deepEqual(disabled.definitions, [])
})

async function seedV2RewriteCommittedBlock(
    t: TestContext,
    options: { original?: string; committedRewrites?: string[] } = {},
) {
    const sessionID = `ses_native_rewrite_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, options)
    return { h, contextMessages }
}

async function enterV2RewriteTransaction(
    t: TestContext,
    h: Awaited<ReturnType<typeof createHousekeepingHarness>>,
    contextMessages: V2Message[],
    options: Pick<V2HarnessOptions, "sessionInfo" | "allowSubAgents" | "customPrompts"> = {},
) {
    const suffix = nextV2FixtureSuffix()
    const entry = {
        messageID: `msg_native_rewrite_entry_${suffix}`,
        callID: `call_native_rewrite_entry_${suffix}`,
    }
    pushV2RunningCall(
        contextMessages,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        ...options,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)
    return { v2Harness, entry }
}

test("v2 rewrite_summary registers a v2 schema and runtime description", async (t) => {
    const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)
    const { v2Harness } = await enterV2RewriteTransaction(t, h, contextMessages)
    const definition = v2Harness.requiredTool("rewrite_summary")
    assert.equal(definition.input?.type, "object")
    assert.equal(definition.input?.additionalProperties, false)
    assert.equal(definition.input?.required?.length, 2)
    assert.ok(definition.input?.required?.includes("blockId"))
    assert.ok(definition.input?.required?.includes("summary"))
    assert.equal(definition.input?.required?.includes("version"), false)
    assert.equal(definition.input?.properties?.blockId?.type, "number")
    assert.equal(definition.input?.properties?.summary?.type, "string")
    assert.equal(definition.options?.codemode, false)
    assert.match(definition.description, /Rewrite a compression block's summary/)
    assert.match(definition.description, /THE FORMAT OF REWRITE_SUMMARY/)
})

test("v2 rewrite_summary stages a trimmed rewrite and leaves committed versions unchanged", async (t) => {
    const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)
    const { v2Harness } = await enterV2RewriteTransaction(t, h, contextMessages)
    const rewrite = {
        messageID: "msg_native_rewrite_stage",
        callID: "call_native_rewrite_stage",
    }
    const input = { blockId: 1, summary: " \n  Trimmed parser rewrite.\t " }
    const result = await recordV2ToolResult(v2Harness, "rewrite_summary", input, rewrite)
    assert.equal(
        result,
        "Rewrote summary for block 1 (v2 now active). Previous versions can be toggled with /dcp toggle 1.",
    )

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Active version: v2 \(rewrite\)/)
    assert.match(listing, /2 version\(s\) available/)
    assert.doesNotMatch(listing, /Pending edit buffer/)
    assert.equal(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 2 }),
        "Block #1 — Parser\nv2 (rewrite):\n\nTrimmed parser rewrite.",
    )

    const persisted = await persistedBlock(h.sessionID)
    assert.equal(persisted?.activeVersionIndex, 1)
    assert.deepEqual(persisted?.summaryVersions, [])
})

test("v2 rewrite_summary accumulates successive rewrites as draft versions", async (t) => {
    const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)
    const { v2Harness } = await enterV2RewriteTransaction(t, h, contextMessages)
    for (const [index, summary] of ["First draft rewrite.", "Second draft rewrite."].entries()) {
        const input = { blockId: 1, summary }
        await recordV2ToolResult(v2Harness, "rewrite_summary", input, {
            messageID: `msg_native_rewrite_accumulate_${index}`,
            callID: `call_native_rewrite_accumulate_${index}`,
            created: 20 + index,
        })
    }

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Active version: v3 \(rewrite\)/)
    assert.match(listing, /3 version\(s\) available/)
    assert.equal(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 2 }),
        "Block #1 — Parser\nv2 (rewrite):\n\nFirst draft rewrite.",
    )
    assert.equal(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 3 }),
        "Block #1 — Parser\nv3 (rewrite):\n\nSecond draft rewrite.",
    )

    const persisted = await persistedBlock(h.sessionID)
    assert.equal(persisted?.activeVersionIndex, 1)
    assert.deepEqual(persisted?.summaryVersions, [])
})

for (const pending of ["append", "edit"] as const) {
    test(`v2 rewrite_summary materializes a pending ${pending} as its own version before the rewrite`, async (t) => {
        const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)
        const { v2Harness } = await enterV2RewriteTransaction(t, h, contextMessages)
        const pendingInput =
            pending === "append"
                ? { blockId: 1, text: " Added detail." }
                : { blockId: 1, oldString: "parser", newString: "Lexer", replaceAll: false }
        await recordV2ToolResult(
            v2Harness,
            pending === "append" ? "append_summary" : "edit_summary",
            pendingInput,
            {
                messageID: `msg_native_rewrite_pending_${pending}`,
                callID: `call_native_rewrite_pending_${pending}`,
            },
        )
        const pendingText =
            pending === "append"
                ? "Original parser findings. Added detail."
                : "Original Lexer findings."
        const before = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
        assert.match(before, /Pending edit buffer/)
        assert.ok(before.includes(pendingText), before)

        await recordV2ToolResult(
            v2Harness,
            "rewrite_summary",
            { blockId: 1, summary: "Replacement rewrite." },
            {
                messageID: `msg_native_rewrite_after_pending_${pending}`,
                callID: `call_native_rewrite_after_pending_${pending}`,
                created: 20,
            },
        )

        const draft = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
        assert.match(draft, /Active version: v3 \(rewrite\)/)
        assert.match(draft, /3 version\(s\) available/)
        assert.doesNotMatch(draft, /Pending edit buffer/)
        assert.equal(
            await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 2 }),
            `Block #1 — Parser\nv2 (rewrite):\n\n${pendingText}`,
        )
        assert.equal(
            await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 3 }),
            "Block #1 — Parser\nv3 (rewrite):\n\nReplacement rewrite.",
        )

        const persistedBeforeLeave = await persistedBlock(h.sessionID)
        assert.equal(persistedBeforeLeave?.activeVersionIndex, 1)
        assert.deepEqual(persistedBeforeLeave?.summaryVersions, [])

        const leave = {
            messageID: `msg_native_rewrite_pending_leave_${pending}`,
            callID: `call_native_rewrite_pending_leave_${pending}`,
        }
        const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
        assert.match(receipt, /b1 v3/)
        v2Harness.appendToolCall(
            leave.messageID,
            leave.callID,
            "leave_housekeeping",
            { force: true },
            { text: receipt, created: 30 },
        )

        const committed = await persistedBlock(h.sessionID)
        assert.equal(committed?.activeVersionIndex, 3)
        assert.deepEqual(committed?.summaryVersions, [pendingText, "Replacement rewrite."])
        assert.equal(committed?.pendingEditBuffer, undefined)

        const fresh = await createV2Harness(t, {
            root: h.root,
            sessionID: h.sessionID,
            contextMessages: v2Harness.getContext(),
        })
        const freshListing = await fresh.execute("fetch_summary_versions", { blockId: 1 })
        assert.match(freshListing, /Active version: v3 \(rewrite\)/)
        assert.match(freshListing, /3 version\(s\) available/)
        assert.doesNotMatch(freshListing, /Pending edit buffer/)
    })
}

test("v2 rewrite_summary retries the same message and call once, including a fresh v2 setup", async (t) => {
    const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)
    const { v2Harness } = await enterV2RewriteTransaction(t, h, contextMessages)
    const rewrite = {
        messageID: "msg_native_rewrite_retry_call",
        callID: "call_native_rewrite_retry_call",
    }
    const input = { blockId: 1, summary: "Retry-safe rewrite." }
    const firstResult = await recordV2ToolResult(v2Harness, "rewrite_summary", input, rewrite)
    const before = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(before, /Retry-safe rewrite\./)

    assert.equal(await v2Harness.execute("rewrite_summary", input, rewrite), firstResult)
    assert.equal(await v2Harness.execute("fetch_summary_versions", { blockId: 1 }), before)

    const fresh = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: v2Harness.getContext(),
    })
    assert.equal(await fresh.execute("rewrite_summary", input, rewrite), firstResult)
    assert.equal(await fresh.execute("fetch_summary_versions", { blockId: 1 }), before)

    const after = await persistedBlock(h.sessionID)
    assert.equal(after?.activeVersionIndex, 1)
    assert.deepEqual(after?.summaryVersions, [])
})

test("v2 rewrite_summary applies the same summary again from a distinct call", async (t) => {
    const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)
    const { v2Harness } = await enterV2RewriteTransaction(t, h, contextMessages)
    for (const [index, callID] of [
        "call_native_rewrite_repeat_first",
        "call_native_rewrite_repeat_second",
    ].entries()) {
        const messageID = `msg_native_rewrite_repeat_${index}`
        const input = { blockId: 1, summary: "Repeated rewrite." }
        await recordV2ToolResult(v2Harness, "rewrite_summary", input, {
            messageID,
            callID,
            created: 20 + index,
        })
    }

    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Active version: v3 \(rewrite\)/)
    assert.match(listing, /3 version\(s\) available/)
    assert.equal(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 2 }),
        "Block #1 — Parser\nv2 (rewrite):\n\nRepeated rewrite.",
    )
    assert.equal(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 3 }),
        "Block #1 — Parser\nv3 (rewrite):\n\nRepeated rewrite.",
    )
})

test("v2 forced leave publishes the active rewrite and a fresh setup sees no pending buffer", async (t) => {
    const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)
    const { v2Harness } = await enterV2RewriteTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "rewrite_summary",
        { blockId: 1, summary: "Published rewrite." },
        {
            messageID: "msg_native_rewrite_publish",
            callID: "call_native_rewrite_publish",
        },
    )

    const leave = {
        messageID: "msg_native_rewrite_publish_leave",
        callID: "call_native_rewrite_publish_leave",
    }
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    assert.match(receipt, /b1 v2/)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        { text: receipt, created: 30 },
    )

    const committed = await persistedBlock(h.sessionID)
    assert.equal(committed?.activeVersionIndex, 2)
    assert.deepEqual(committed?.summaryVersions, ["Published rewrite."])
    assert.equal(committed?.pendingEditBuffer, undefined)

    const fresh = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: v2Harness.getContext(),
    })
    const listing = await fresh.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Active version: v2 \(rewrite\)/)
    assert.match(listing, /2 version\(s\) available/)
    assert.doesNotMatch(listing, /Pending edit buffer/)
    assert.equal(
        await fresh.execute("fetch_summary_versions", { blockId: 1, version: 2 }),
        "Block #1 — Parser\nv2 (rewrite):\n\nPublished rewrite.",
    )
})

test("v2 rewrite_summary requires an active housekeeping transaction", async (t) => {
    const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })

    await assert.rejects(
        v2Harness.execute(
            "rewrite_summary",
            { blockId: 1, summary: "No entry." },
            { messageID: "msg_native_rewrite_no_entry", callID: "call_native_rewrite_no_entry" },
        ),
        /enter_housekeeping|before making/i,
    )
    const persisted = await persistedBlock(h.sessionID)
    assert.equal(persisted?.activeVersionIndex, 1)
    assert.deepEqual(persisted?.summaryVersions, [])
})

test("v2 rewrite_summary rejects a missing block without corrupting draft versions", async (t) => {
    const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)
    const { v2Harness } = await enterV2RewriteTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "rewrite_summary",
        { blockId: 1, summary: "Retained draft." },
        {
            messageID: "msg_native_rewrite_missing_retained",
            callID: "call_native_rewrite_missing_retained",
        },
    )

    await assert.rejects(
        v2Harness.execute(
            "rewrite_summary",
            { blockId: 999, summary: "Wrong block." },
            {
                messageID: "msg_native_rewrite_missing_block",
                callID: "call_native_rewrite_missing_block",
            },
        ),
        /Block 999 not found/,
    )
    const retained = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(retained, /Active version: v2 \(rewrite\)/)
    assert.match(retained, /Retained draft\./)
    assert.doesNotMatch(retained, /Wrong block\./)

    await recordV2ToolResult(
        v2Harness,
        "rewrite_summary",
        { blockId: 1, summary: "After missing block." },
        {
            messageID: "msg_native_rewrite_missing_valid",
            callID: "call_native_rewrite_missing_valid",
        },
    )
    const after = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(after, /Active version: v3 \(rewrite\)/)
    assert.match(after, /Retained draft\./)
    assert.match(after, /After missing block\./)
})

test("v2 rewrite_summary rejects blank summaries without materializing the pending buffer", async (t) => {
    const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)
    const { v2Harness } = await enterV2RewriteTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "append_summary",
        { blockId: 1, text: " Retained detail." },
        {
            messageID: "msg_native_rewrite_blank_append",
            callID: "call_native_rewrite_blank_append",
        },
    )

    for (const [index, summary] of ["", " \n\t "].entries()) {
        await assert.rejects(
            v2Harness.execute(
                "rewrite_summary",
                { blockId: 1, summary },
                {
                    messageID: `msg_native_rewrite_blank_${index}`,
                    callID: `call_native_rewrite_blank_${index}`,
                },
            ),
            /empty/i,
        )
        const preserved = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
        assert.match(preserved, /Pending edit buffer/)
        assert.match(preserved, /1 version\(s\) available/)
        assert.ok(preserved.includes("Original parser findings. Retained detail."), preserved)
    }

    await recordV2ToolResult(
        v2Harness,
        "rewrite_summary",
        { blockId: 1, summary: "Valid rewrite." },
        {
            messageID: "msg_native_rewrite_blank_valid",
            callID: "call_native_rewrite_blank_valid",
        },
    )
    const after = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(after, /Active version: v3 \(rewrite\)/)
    assert.match(after, /3 version\(s\) available/)
    assert.doesNotMatch(after, /Pending edit buffer/)
    assert.equal(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 2 }),
        "Block #1 — Parser\nv2 (rewrite):\n\nOriginal parser findings. Retained detail.",
    )
    assert.equal(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 3 }),
        "Block #1 — Parser\nv3 (rewrite):\n\nValid rewrite.",
    )

    const persisted = await persistedBlock(h.sessionID)
    assert.equal(persisted?.activeVersionIndex, 1)
    assert.deepEqual(persisted?.summaryVersions, [])
})

test("v2 rewrite_summary keeps two sessions' draft versions isolated in one setup", async (t) => {
    const firstSessionID = `ses_native_rewrite_isolated_first_${randomUUID()}`
    const first = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(firstSessionID),
    })
    const firstContext = await seedVersionedSummaryFixture(first, {
        original: "First original findings.",
    })
    const secondSessionID = `ses_native_rewrite_isolated_second_${randomUUID()}`
    const second = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(secondSessionID),
    })
    const secondContext = await seedVersionedSummaryFixture(second, {
        original: "Second original findings.",
    })
    const firstEntry = {
        messageID: "msg_native_rewrite_isolated_first_entry",
        callID: "call_native_rewrite_isolated_first_entry",
    }
    const secondEntry = {
        messageID: "msg_native_rewrite_isolated_second_entry",
        callID: "call_native_rewrite_isolated_second_entry",
    }
    pushV2RunningCall(
        firstContext,
        first.sessionID,
        firstEntry.messageID,
        firstEntry.callID,
        "enter_housekeeping",
    )
    pushV2RunningCall(
        secondContext,
        second.sessionID,
        secondEntry.messageID,
        secondEntry.callID,
        "enter_housekeeping",
    )

    const v2Harness = await createV2Harness(t, {
        root: first.root,
        sessionID: first.sessionID,
        contextMessages: firstContext,
    })
    v2Harness.setContextFor(second.sessionID, secondContext)
    v2Harness.setSessionInfoFor(first.sessionID, { id: first.sessionID })
    v2Harness.setSessionInfoFor(second.sessionID, { id: second.sessionID })

    await v2Harness.execute("enter_housekeeping", {}, firstEntry)
    await v2Harness.execute(
        "enter_housekeeping",
        {},
        {
            ...secondEntry,
            sessionID: second.sessionID,
        },
    )
    await recordV2ToolResult(
        v2Harness,
        "rewrite_summary",
        { blockId: 1, summary: "First rewritten summary." },
        {
            messageID: "msg_native_rewrite_isolated_first",
            callID: "call_native_rewrite_isolated_first",
        },
    )
    await recordV2ToolResult(
        v2Harness,
        "rewrite_summary",
        { blockId: 1, summary: "Second rewritten summary." },
        {
            messageID: "msg_native_rewrite_isolated_second",
            callID: "call_native_rewrite_isolated_second",
            sessionID: second.sessionID,
        },
    )

    const firstListing = await v2Harness.execute(
        "fetch_summary_versions",
        { blockId: 1 },
        { sessionID: first.sessionID },
    )
    const secondListing = await v2Harness.execute(
        "fetch_summary_versions",
        { blockId: 1 },
        { sessionID: second.sessionID },
    )
    assert.match(firstListing, /First rewritten summary\./)
    assert.equal(firstListing.includes("Second rewritten summary."), false)
    assert.match(secondListing, /Second rewritten summary\./)
    assert.equal(secondListing.includes("First rewritten summary."), false)

    const firstPersisted = await persistedBlock(first.sessionID)
    const secondPersisted = await persistedBlock(second.sessionID)
    assert.equal(firstPersisted?.activeVersionIndex, 1)
    assert.deepEqual(firstPersisted?.summaryVersions, [])
    assert.equal(secondPersisted?.activeVersionIndex, 1)
    assert.deepEqual(secondPersisted?.summaryVersions, [])
})

test("v2 rewrite_summary asserts permission before any session read and reports its v2 source", async (t) => {
    const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        assertError: new Error("permission denied"),
    })
    const messageID = "msg_native_rewrite_permission"
    const callID = "call_native_rewrite_permission"
    v2Harness.requiredTool("rewrite_summary")

    let returned: unknown
    await assert.rejects(async () => {
        returned = await v2Harness.execute(
            "rewrite_summary",
            { blockId: 1, summary: "Denied rewrite." },
            { messageID, callID },
        )
    }, /permission|denied/i)
    assert.equal(returned, undefined)
    assert.equal(v2Harness.context.mock.callCount(), 0)
    assert.equal(v2Harness.get.mock.callCount(), 0)
    assert.deepEqual(v2Harness.assertPermission.mock.calls.at(-1)?.arguments[0], {
        sessionID: h.sessionID,
        agent: "assistant",
        action: "rewrite_summary",
        resources: ["*"],
        source: { type: "tool", messageID, id: callID },
    })
})

test("v2 rewrite_summary propagates history and metadata read failures", async (t) => {
    const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)

    const historyFailure = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        contextError: new Error("v2 history read failed"),
    })
    assert.ok(historyFailure.tool("rewrite_summary"))
    await assert.rejects(
        historyFailure.execute("rewrite_summary", { blockId: 1, summary: "History rewrite." }),
        /history/i,
    )

    const metadataFailure = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        getError: new Error("v2 session metadata read failed"),
    })
    assert.ok(metadataFailure.tool("rewrite_summary"))
    await assert.rejects(
        metadataFailure.execute("rewrite_summary", { blockId: 1, summary: "Metadata rewrite." }),
        /metadata/i,
    )
})

test("v2 rewrite_summary follows the subagent policy", async (t) => {
    const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)
    const sessionInfo = { id: h.sessionID, parentID: "msg_parent_session" }

    const disallowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        sessionInfo,
        allowSubAgents: false,
    })
    assert.ok(disallowed.tool("rewrite_summary"))
    await assert.rejects(
        disallowed.execute("rewrite_summary", { blockId: 1, summary: "Denied rewrite." }),
        /subagent|sub-agent|parent/i,
    )

    const { v2Harness } = await enterV2RewriteTransaction(t, h, contextMessages, {
        sessionInfo,
        allowSubAgents: true,
    })
    await recordV2ToolResult(
        v2Harness,
        "rewrite_summary",
        { blockId: 1, summary: "Allowed rewrite." },
        {
            messageID: "msg_native_rewrite_subagent",
            callID: "call_native_rewrite_subagent",
        },
    )
    assert.match(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1 }),
        /Allowed rewrite\./,
    )
})

test("v2 rewrite_summary is omitted by DCP deny and disabled setup", async (t) => {
    const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)

    const allowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    assert.ok(allowed.tool("rewrite_summary"))

    const denied = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        compressPermission: "deny",
    })
    assert.equal(denied.tool("rewrite_summary"), undefined)

    const disabled = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        enabled: false,
    })
    assert.equal(disabled.tool("rewrite_summary"), undefined)
    assert.deepEqual(disabled.definitions, [])
})

test("v2 rewrite_summary uses the configured runtime description", async (t) => {
    const { h, contextMessages } = await seedV2RewriteCommittedBlock(t)
    const overrideDir = join(h.root, ".opencode", "dcp-prompts", "overrides")
    await mkdir(overrideDir, { recursive: true })
    await writeFile(join(overrideDir, "rewrite-summary.md"), "Configured rewrite instructions.\n")

    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        customPrompts: true,
    })
    const definition = v2Harness.requiredTool("rewrite_summary")
    assert.match(definition.description, /Configured rewrite instructions\./)
    assert.match(definition.description, /THE FORMAT OF REWRITE_SUMMARY/)
    assert.doesNotMatch(
        definition.description,
        /Rewrite a compression block's summary to a shorter or focused version/,
    )
})

async function seedV2ToggleCommittedBlock(
    t: TestContext,
    options: {
        original?: string
        committedRewrites?: string[]
        autotoggle?: "on" | "off"
    } = {},
) {
    const sessionID = `ses_native_toggle_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h, {
        original: options.original,
        committedRewrites: options.committedRewrites,
    })
    if (options.autotoggle === "on") await h.command("autotoggle on")
    if (options.autotoggle === "off") {
        await h.command("autotoggle on")
        await h.command("autotoggle off")
    }
    return { h, contextMessages }
}

async function enterV2ToggleTransaction(
    t: TestContext,
    h: Awaited<ReturnType<typeof createHousekeepingHarness>>,
    contextMessages: V2Message[],
    options: Pick<V2HarnessOptions, "sessionInfo" | "allowSubAgents"> = {},
) {
    const suffix = nextV2FixtureSuffix()
    const entry = {
        messageID: `msg_native_toggle_entry_${suffix}`,
        callID: `call_native_toggle_entry_${suffix}`,
    }
    pushV2RunningCall(
        contextMessages,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        ...options,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)
    return { v2Harness, entry }
}

test("v2 toggle_summary_version registers the shared v2 schema and exact description", async (t) => {
    const { h, contextMessages } = await seedV2ToggleCommittedBlock(t, {
        autotoggle: "on",
    })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    const definition = v2Harness.requiredTool("toggle_summary_version")
    assert.equal(definition.input?.type, "object")
    assert.equal(definition.input?.additionalProperties, false)
    assert.deepEqual([...(definition.input?.required ?? [])].sort(), ["blockId", "version"])
    assert.deepEqual(Object.keys(definition.input?.properties ?? {}).sort(), ["blockId", "version"])
    assert.equal(definition.input?.properties?.blockId?.type, "number")
    assert.equal(definition.input?.properties?.version?.type, "number")
    assert.equal(definition.options?.codemode, false)
    assert.equal(
        definition.description,
        [
            "Switch the active summary version of a compressed block.",
            "",
            "Use after calling fetch_summary_versions to inspect available versions, then call this tool to switch.",
            "Version 0 disables the summary (block content is no longer summarized in context).",
            "Version 1 is the original summary produced at compression time.",
            "Versions 2+ are rewrite summaries produced via rewrite_summary or edit_summary.",
            "",
            "Requires /dcp autotoggle on to be enabled in the session.",
            "",
            "THE FORMAT",
            "{",
            "  blockId: number,    // Block ID to toggle (e.g. 3)",
            "  version: number     // Target version: 0=disabled, 1=original, 2+=rewrite",
            "}",
        ].join("\n"),
    )
})

for (const version of [0, 1, 2, 3]) {
    const label = version === 0 ? "disabled" : `v${version}`
    test(`v2 toggle_summary_version selects ${label} in the draft and a forced leave persists it`, async (t) => {
        const { h, contextMessages } = await seedV2ToggleCommittedBlock(t, {
            original: "Original parser findings.",
            committedRewrites: ["First parser rewrite.", "Latest parser rewrite."],
            autotoggle: "on",
        })
        const before = await persistedBlock(h.sessionID)
        assert.equal(before?.activeVersionIndex, 3)
        const { v2Harness } = await enterV2ToggleTransaction(t, h, contextMessages)

        const input = { blockId: 1, version }
        const result = await recordV2ToolResult(v2Harness, "toggle_summary_version", input, {
            messageID: `msg_native_toggle_select_${version}`,
            callID: `call_native_toggle_select_${version}`,
        })
        assert.equal(result, `Block #1 summary set to ${label}.`)

        const draft = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
        assert.match(draft, new RegExp(`Active version: ${label}\\b`))
        assert.match(draft, /3 version\(s\) available/)
        const unchanged = await persistedBlock(h.sessionID)
        assert.equal(unchanged?.activeVersionIndex, 3)
        assert.deepEqual(unchanged?.summaryVersions, [
            "First parser rewrite.",
            "Latest parser rewrite.",
        ])

        const leave = {
            messageID: `msg_native_toggle_leave_${version}`,
            callID: `call_native_toggle_leave_${version}`,
        }
        const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
        assert.match(receipt, /Housekeeping complete/)
        v2Harness.appendToolCall(
            leave.messageID,
            leave.callID,
            "leave_housekeeping",
            { force: true },
            { text: receipt, created: 30 },
        )

        const committed = await persistedBlock(h.sessionID)
        assert.equal(committed?.activeVersionIndex, version)
        assert.deepEqual(committed?.summaryVersions, [
            "First parser rewrite.",
            "Latest parser rewrite.",
        ])

        const fresh = await createV2Harness(t, {
            root: h.root,
            sessionID: h.sessionID,
            contextMessages: v2Harness.getContext(),
        })
        const listing = await fresh.execute("fetch_summary_versions", { blockId: 1 })
        assert.match(listing, new RegExp(`Active version: ${label}\\b`))
        assert.match(listing, /3 version\(s\) available/)
    })
}

for (const mode of ["default", "explicit"] as const) {
    test(`v2 toggle_summary_version rejects ${mode === "default" ? "default-disabled" : "explicitly disabled"} autotoggle and preserves the pending draft`, async (t) => {
        const { h, contextMessages } = await seedV2ToggleCommittedBlock(t, {
            original: "Original parser findings.",
            autotoggle: mode === "explicit" ? "off" : undefined,
        })
        const { v2Harness } = await enterV2ToggleTransaction(t, h, contextMessages)
        const append = {
            messageID: `msg_native_toggle_autotoggle_${mode}`,
            callID: `call_native_toggle_autotoggle_${mode}`,
        }
        await recordV2ToolResult(
            v2Harness,
            "append_summary",
            { blockId: 1, text: " Retained pending detail." },
            append,
        )
        const before = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
        assert.match(before, /Pending edit buffer/)
        assert.match(before, /Active version: v1\b/)

        await assert.rejects(
            v2Harness.execute(
                "toggle_summary_version",
                { blockId: 1, version: 0 },
                {
                    messageID: `msg_native_toggle_autotoggle_rejected_${mode}`,
                    callID: `call_native_toggle_autotoggle_rejected_${mode}`,
                },
            ),
            /autotoggle/i,
        )

        const preserved = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
        assert.equal(preserved, before)

        const leave = {
            messageID: `msg_native_toggle_autotoggle_leave_${mode}`,
            callID: `call_native_toggle_autotoggle_leave_${mode}`,
        }
        const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
        assert.match(receipt, /Housekeeping complete/)
        v2Harness.appendToolCall(
            leave.messageID,
            leave.callID,
            "leave_housekeeping",
            { force: true },
            { text: receipt, created: 30 },
        )

        const committed = await persistedBlock(h.sessionID)
        assert.equal(committed?.activeVersionIndex, 2)
        assert.deepEqual(committed?.summaryVersions, [
            "Original parser findings. Retained pending detail.",
        ])
    })
}

test("v2 toggle_summary_version requires an active housekeeping transaction even when autotoggle is enabled", async (t) => {
    const { h, contextMessages } = await seedV2ToggleCommittedBlock(t, {
        original: "Original parser findings.",
        autotoggle: "on",
    })
    const before = await persistedBlock(h.sessionID)
    assert.equal(before?.activeVersionIndex, 1)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })

    await assert.rejects(
        v2Harness.execute(
            "toggle_summary_version",
            { blockId: 1, version: 0 },
            {
                messageID: "msg_native_toggle_no_entry",
                callID: "call_native_toggle_no_entry",
            },
        ),
        /enter_housekeeping|before making/i,
    )

    const after = await persistedBlock(h.sessionID)
    assert.equal(after?.activeVersionIndex, 1)
    assert.match(
        await v2Harness.execute("fetch_summary_versions", { blockId: 1 }),
        /Active version: v1\b/,
    )
})

test("v2 toggle_summary_version selects the original on a block with no rewrites", async (t) => {
    const { h, contextMessages } = await seedV2ToggleCommittedBlock(t, {
        original: "Original parser findings.",
        autotoggle: "on",
    })
    const { v2Harness } = await enterV2ToggleTransaction(t, h, contextMessages)

    const result = await recordV2ToolResult(
        v2Harness,
        "toggle_summary_version",
        { blockId: 1, version: 1 },
        {
            messageID: "msg_native_toggle_original_only",
            callID: "call_native_toggle_original_only",
        },
    )
    assert.equal(result, "Block #1 summary set to v1.")
    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Active version: v1 \(original\)/)
    assert.match(listing, /1 version\(s\) available/)

    const leave = {
        messageID: "msg_native_toggle_original_only_leave",
        callID: "call_native_toggle_original_only_leave",
    }
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        { text: receipt, created: 30 },
    )

    const committed = await persistedBlock(h.sessionID)
    assert.equal(committed?.activeVersionIndex, 1)
    assert.deepEqual(committed?.summaryVersions, [])

    const fresh = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: v2Harness.getContext(),
    })
    assert.match(
        await fresh.execute("fetch_summary_versions", { blockId: 1 }),
        /Active version: v1 \(original\)/,
    )
})

for (const pending of ["append", "edit"] as const) {
    test(`v2 toggle_summary_version materializes a pending ${pending} before selecting its rewrite version`, async (t) => {
        const { h, contextMessages } = await seedV2ToggleCommittedBlock(t, {
            original: "Original parser findings.",
            autotoggle: "on",
        })
        const { v2Harness } = await enterV2ToggleTransaction(t, h, contextMessages)
        const pendingInput =
            pending === "append"
                ? { blockId: 1, text: " Added detail." }
                : { blockId: 1, oldString: "parser", newString: "Lexer", replaceAll: false }
        await recordV2ToolResult(
            v2Harness,
            pending === "append" ? "append_summary" : "edit_summary",
            pendingInput,
            {
                messageID: `msg_native_toggle_pending_${pending}`,
                callID: `call_native_toggle_pending_${pending}`,
            },
        )
        const pendingText =
            pending === "append"
                ? "Original parser findings. Added detail."
                : "Original Lexer findings."
        const before = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
        assert.match(before, /Pending edit buffer/)
        assert.match(before, /Active version: v1\b/)
        assert.ok(before.includes(pendingText), before)

        const result = await recordV2ToolResult(
            v2Harness,
            "toggle_summary_version",
            { blockId: 1, version: 2 },
            {
                messageID: `msg_native_toggle_after_pending_${pending}`,
                callID: `call_native_toggle_after_pending_${pending}`,
                created: 20,
            },
        )
        assert.equal(result, "Block #1 summary set to v2.")

        const draft = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
        assert.match(draft, /Active version: v2 \(rewrite\)/)
        assert.match(draft, /2 version\(s\) available/)
        assert.doesNotMatch(draft, /Pending edit buffer/)
        assert.equal(
            await v2Harness.execute("fetch_summary_versions", { blockId: 1, version: 2 }),
            `Block #1 — Parser\nv2 (rewrite):\n\n${pendingText}`,
        )

        const persistedBeforeLeave = await persistedBlock(h.sessionID)
        assert.equal(persistedBeforeLeave?.activeVersionIndex, 1)
        assert.deepEqual(persistedBeforeLeave?.summaryVersions, [])

        const leave = {
            messageID: `msg_native_toggle_pending_leave_${pending}`,
            callID: `call_native_toggle_pending_leave_${pending}`,
        }
        const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
        assert.match(receipt, /b1 v2/)
        v2Harness.appendToolCall(
            leave.messageID,
            leave.callID,
            "leave_housekeeping",
            { force: true },
            { text: receipt, created: 30 },
        )

        const committed = await persistedBlock(h.sessionID)
        assert.equal(committed?.activeVersionIndex, 2)
        assert.deepEqual(committed?.summaryVersions, [pendingText])
        assert.equal(committed?.pendingEditBuffer, undefined)

        const fresh = await createV2Harness(t, {
            root: h.root,
            sessionID: h.sessionID,
            contextMessages: v2Harness.getContext(),
        })
        const freshListing = await fresh.execute("fetch_summary_versions", { blockId: 1 })
        assert.match(freshListing, /Active version: v2 \(rewrite\)/)
        assert.match(freshListing, /2 version\(s\) available/)
        assert.doesNotMatch(freshListing, /Pending edit buffer/)
    })
}

test("v2 toggle_summary_version rejects invalid or missing versions without losing the pending buffer and recovers", async (t) => {
    const { h, contextMessages } = await seedV2ToggleCommittedBlock(t, {
        original: "Original parser findings.",
        autotoggle: "on",
    })
    const { v2Harness } = await enterV2ToggleTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "append_summary",
        { blockId: 1, text: " Retained pending detail." },
        {
            messageID: "msg_native_toggle_invalid_pending",
            callID: "call_native_toggle_invalid_pending",
        },
    )
    const before = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(before, /Pending edit buffer/)
    assert.match(before, /Active version: v1\b/)
    assert.match(before, /Original parser findings\. Retained pending detail\./)

    for (const version of [-1, 1.5, 99]) {
        await assert.rejects(
            v2Harness.execute(
                "toggle_summary_version",
                { blockId: 1, version },
                {
                    messageID: `msg_native_toggle_invalid_${version}`,
                    callID: `call_native_toggle_invalid_${version}`,
                },
            ),
            /version/i,
        )
        assert.equal(await v2Harness.execute("fetch_summary_versions", { blockId: 1 }), before)
    }

    await assert.rejects(
        v2Harness.execute(
            "toggle_summary_version",
            { blockId: 999, version: 1 },
            {
                messageID: "msg_native_toggle_missing_block",
                callID: "call_native_toggle_missing_block",
            },
        ),
        /Block 999 not found/,
    )
    assert.equal(await v2Harness.execute("fetch_summary_versions", { blockId: 1 }), before)

    const retained = await persistedBlock(h.sessionID)
    assert.equal(retained?.activeVersionIndex, 1)
    assert.deepEqual(retained?.summaryVersions, [])

    await recordV2ToolResult(
        v2Harness,
        "toggle_summary_version",
        { blockId: 1, version: 2 },
        {
            messageID: "msg_native_toggle_invalid_recovered",
            callID: "call_native_toggle_invalid_recovered",
        },
    )
    const recovered = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(recovered, /Active version: v2 \(rewrite\)/)
    assert.match(recovered, /2 version\(s\) available/)
    assert.doesNotMatch(recovered, /Pending edit buffer/)

    const leave = {
        messageID: "msg_native_toggle_invalid_leave",
        callID: "call_native_toggle_invalid_leave",
    }
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        { text: receipt, created: 30 },
    )
    const committed = await persistedBlock(h.sessionID)
    assert.equal(committed?.activeVersionIndex, 2)
    assert.deepEqual(committed?.summaryVersions, [
        "Original parser findings. Retained pending detail.",
    ])
})

test("v2 toggle_summary_version retries the same message and call without reapplying a different selection, including fresh setup", async (t) => {
    const { h, contextMessages } = await seedV2ToggleCommittedBlock(t, {
        original: "Original parser findings.",
        committedRewrites: ["First parser rewrite.", "Latest parser rewrite."],
        autotoggle: "on",
    })
    const { v2Harness } = await enterV2ToggleTransaction(t, h, contextMessages)
    const retry = {
        messageID: "msg_native_toggle_retry",
        callID: "call_native_toggle_retry",
    }
    const firstResult = await recordV2ToolResult(
        v2Harness,
        "toggle_summary_version",
        { blockId: 1, version: 2 },
        retry,
    )
    assert.equal(firstResult, "Block #1 summary set to v2.")
    const afterFirst = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(afterFirst, /Active version: v2 \(rewrite\)/)

    assert.equal(
        await v2Harness.execute("toggle_summary_version", { blockId: 1, version: 1 }, retry),
        firstResult,
    )
    assert.equal(await v2Harness.execute("fetch_summary_versions", { blockId: 1 }), afterFirst)

    await recordV2ToolResult(
        v2Harness,
        "toggle_summary_version",
        { blockId: 1, version: 1 },
        {
            messageID: "msg_native_toggle_retry_distinct",
            callID: "call_native_toggle_retry_distinct",
            created: 30,
        },
    )
    const afterDistinct = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(afterDistinct, /Active version: v1 \(original\)/)

    assert.equal(
        await v2Harness.execute("toggle_summary_version", { blockId: 1, version: 3 }, retry),
        firstResult,
    )
    assert.equal(await v2Harness.execute("fetch_summary_versions", { blockId: 1 }), afterDistinct)

    const fresh = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: v2Harness.getContext(),
    })
    assert.equal(
        await fresh.execute("toggle_summary_version", { blockId: 1, version: 0 }, retry),
        firstResult,
    )
    assert.equal(await fresh.execute("fetch_summary_versions", { blockId: 1 }), afterDistinct)

    const leave = {
        messageID: "msg_native_toggle_retry_leave",
        callID: "call_native_toggle_retry_leave",
    }
    const receipt = await fresh.execute("leave_housekeeping", { force: true }, leave)
    fresh.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        { text: receipt, created: 40 },
    )
    assert.equal((await persistedBlock(h.sessionID))?.activeVersionIndex, 1)
})

test("v2 toggle_summary_version isolates autotoggle and selection across sessions in one setup", async (t) => {
    const firstSessionID = `ses_native_toggle_isolated_first_${randomUUID()}`
    const first = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(firstSessionID),
    })
    const firstContext = await seedVersionedSummaryFixture(first, {
        original: "First original findings.",
        committedRewrites: ["First rewrite."],
    })
    await first.command("autotoggle on")
    const secondSessionID = `ses_native_toggle_isolated_second_${randomUUID()}`
    const second = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(secondSessionID),
    })
    const secondContext = await seedVersionedSummaryFixture(second, {
        original: "Second original findings.",
        committedRewrites: ["Second rewrite.", "Second latest rewrite."],
    })
    const firstEntry = {
        messageID: "msg_native_toggle_isolated_first_entry",
        callID: "call_native_toggle_isolated_first_entry",
    }
    const secondEntry = {
        messageID: "msg_native_toggle_isolated_second_entry",
        callID: "call_native_toggle_isolated_second_entry",
    }
    pushV2RunningCall(
        firstContext,
        first.sessionID,
        firstEntry.messageID,
        firstEntry.callID,
        "enter_housekeeping",
    )
    pushV2RunningCall(
        secondContext,
        second.sessionID,
        secondEntry.messageID,
        secondEntry.callID,
        "enter_housekeeping",
    )

    const v2Harness = await createV2Harness(t, {
        root: first.root,
        sessionID: first.sessionID,
        contextMessages: firstContext,
    })
    v2Harness.setContextFor(second.sessionID, secondContext)
    v2Harness.setSessionInfoFor(first.sessionID, { id: first.sessionID })
    v2Harness.setSessionInfoFor(second.sessionID, { id: second.sessionID })

    await v2Harness.execute("enter_housekeeping", {}, firstEntry)
    await v2Harness.execute(
        "enter_housekeeping",
        {},
        {
            ...secondEntry,
            sessionID: second.sessionID,
        },
    )
    const firstResult = await recordV2ToolResult(
        v2Harness,
        "toggle_summary_version",
        { blockId: 1, version: 1 },
        {
            messageID: "msg_native_toggle_isolated_first",
            callID: "call_native_toggle_isolated_first",
            sessionID: first.sessionID,
        },
    )
    assert.equal(firstResult, "Block #1 summary set to v1.")

    await assert.rejects(
        v2Harness.execute(
            "toggle_summary_version",
            { blockId: 1, version: 1 },
            {
                messageID: "msg_native_toggle_isolated_second",
                callID: "call_native_toggle_isolated_second",
                sessionID: second.sessionID,
            },
        ),
        /autotoggle/i,
    )

    const firstListing = await v2Harness.execute(
        "fetch_summary_versions",
        { blockId: 1 },
        { sessionID: first.sessionID },
    )
    const secondListing = await v2Harness.execute(
        "fetch_summary_versions",
        { blockId: 1 },
        { sessionID: second.sessionID },
    )
    assert.match(firstListing, /Active version: v1 \(original\)/)
    assert.match(firstListing, /First rewrite\./)
    assert.equal(firstListing.includes("Second"), false)
    assert.match(secondListing, /Active version: v3 \(rewrite\)/)
    assert.match(secondListing, /Second latest rewrite\./)
    assert.equal(secondListing.includes("First"), false)

    const firstLeave = {
        messageID: "msg_native_toggle_isolated_first_leave",
        callID: "call_native_toggle_isolated_first_leave",
    }
    const receipt = await v2Harness.execute(
        "leave_housekeeping",
        { force: true },
        { ...firstLeave, sessionID: first.sessionID },
    )
    v2Harness.appendToolCall(
        firstLeave.messageID,
        firstLeave.callID,
        "leave_housekeeping",
        { force: true },
        { sessionID: first.sessionID, text: receipt, created: 30 },
    )

    assert.equal((await persistedBlock(first.sessionID))?.activeVersionIndex, 1)
    assert.equal((await persistedBlock(second.sessionID))?.activeVersionIndex, 3)
})

test("v2 toggle_summary_version asserts permission before any session read and reports its v2 source", async (t) => {
    const { h, contextMessages } = await seedV2ToggleCommittedBlock(t, {
        original: "Original parser findings.",
        autotoggle: "on",
    })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        assertError: new Error("permission denied"),
    })
    const messageID = "msg_native_toggle_permission"
    const callID = "call_native_toggle_permission"
    v2Harness.requiredTool("toggle_summary_version")

    let returned: unknown
    await assert.rejects(async () => {
        returned = await v2Harness.execute(
            "toggle_summary_version",
            { blockId: 1, version: 0 },
            { messageID, callID },
        )
    }, /permission|denied/i)
    assert.equal(returned, undefined)
    assert.equal(v2Harness.context.mock.callCount(), 0)
    assert.equal(v2Harness.get.mock.callCount(), 0)
    assert.deepEqual(v2Harness.assertPermission.mock.calls.at(-1)?.arguments[0], {
        sessionID: h.sessionID,
        agent: "assistant",
        action: "toggle_summary_version",
        resources: ["*"],
        source: { type: "tool", messageID, id: callID },
    })
})

test("v2 toggle_summary_version propagates history and metadata read failures", async (t) => {
    const { h, contextMessages } = await seedV2ToggleCommittedBlock(t, {
        original: "Original parser findings.",
        autotoggle: "on",
    })

    const historyFailure = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        contextError: new Error("v2 history read failed"),
    })
    assert.ok(historyFailure.tool("toggle_summary_version"))
    await assert.rejects(
        historyFailure.execute("toggle_summary_version", { blockId: 1, version: 0 }),
        /history/i,
    )

    const metadataFailure = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        getError: new Error("v2 session metadata read failed"),
    })
    assert.ok(metadataFailure.tool("toggle_summary_version"))
    await assert.rejects(
        metadataFailure.execute("toggle_summary_version", { blockId: 1, version: 0 }),
        /metadata/i,
    )
})

test("v2 toggle_summary_version follows the subagent policy", async (t) => {
    const { h, contextMessages } = await seedV2ToggleCommittedBlock(t, {
        original: "Original parser findings.",
        committedRewrites: ["Allowed rewrite."],
        autotoggle: "on",
    })
    const sessionInfo = { id: h.sessionID, parentID: "msg_parent_session" }

    const disallowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        sessionInfo,
        allowSubAgents: false,
    })
    assert.ok(disallowed.tool("toggle_summary_version"))
    await assert.rejects(
        disallowed.execute(
            "toggle_summary_version",
            { blockId: 1, version: 1 },
            {
                messageID: "msg_native_toggle_subagent_denied",
                callID: "call_native_toggle_subagent_denied",
            },
        ),
        /subagent|sub-agent|parent/i,
    )

    const { v2Harness } = await enterV2ToggleTransaction(t, h, contextMessages, {
        sessionInfo,
        allowSubAgents: true,
    })
    const result = await recordV2ToolResult(
        v2Harness,
        "toggle_summary_version",
        { blockId: 1, version: 1 },
        {
            messageID: "msg_native_toggle_subagent_allowed",
            callID: "call_native_toggle_subagent_allowed",
        },
    )
    assert.equal(result, "Block #1 summary set to v1.")
    const listing = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Active version: v1 \(original\)/)
    assert.match(listing, /2 version\(s\) available/)
})

test("v2 toggle_summary_version is omitted by DCP deny and disabled setup with an allow control", async (t) => {
    const { h, contextMessages } = await seedV2ToggleCommittedBlock(t, {
        original: "Original parser findings.",
    })

    const allowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    assert.ok(allowed.tool("toggle_summary_version"))

    const denied = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        compressPermission: "deny",
    })
    assert.equal(denied.tool("toggle_summary_version"), undefined)

    const disabled = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        enabled: false,
    })
    assert.equal(disabled.tool("toggle_summary_version"), undefined)
    assert.deepEqual(disabled.definitions, [])
})

const EXPAND_BLOCK_DESCRIPTION = [
    "Extend a compressed block's message range to include newer messages.",
    "",
    "Use this tool when you want to widen an existing block's coverage without rewriting its summary. Later, use edit_summary or append_summary to update the text.",
    "",
    "THE FORMAT",
    "{",
    "  blockId: number,",
    '  endId: string   // message ref (e.g. "m0100") for the new end boundary',
    "}",
].join("\n")

async function persistedBlockById(sessionID: string, blockId = 1): Promise<any> {
    const fixture = JSON.parse(await readFile(getSessionFilePath(sessionID), "utf-8")) as any
    return fixture?.prune?.messages?.blocksById?.[blockId]
}

async function loadActiveHousekeeping(sessionID: string) {
    const fixture = JSON.parse(await readFile(getSessionFilePath(sessionID), "utf-8")) as any
    const reference = fixture?.housekeeping as HousekeepingEpisodeRef | undefined
    assert.ok(reference, "expected an active housekeeping reference")
    const repository = createHousekeepingRepository()
    const entry = await repository.readEntry(sessionID, reference.episodeId, reference.entry)
    const staging = await repository.readCheckpoint(sessionID, reference)
    return { entry, staging }
}

async function blockWithStagedChanges(sessionID: string, blockId = 1): Promise<WorkingBlock> {
    const { entry, staging } = await loadActiveHousekeeping(sessionID)
    const block = await readStagedBlock(entry, staging, blockId)
    assert.ok(block, `expected staged block ${blockId}`)
    return block
}

async function seedV2ExpansionCommittedBlock(
    t: TestContext,
    options: {
        summary?: string
        startId?: string
        endId?: string
        second?: { summary: string; startId: string; endId: string }
    } = {},
) {
    const sessionID = `ses_native_expand_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await h.enter()
    await stageBlock(
        h,
        options.summary ?? "Parser findings.",
        options.startId ?? "m0001",
        options.endId ?? "m0002",
    )
    await h.leave()
    addOrdinaryWorkAfterLeave(h, `expansion-first-leave-work-${h.history.length}`)
    if (options.second) {
        await h.enter()
        await stageBlock(h, options.second.summary, options.second.startId, options.second.endId)
        await h.leave()
        addOrdinaryWorkAfterLeave(h, `expansion-second-leave-work-${h.history.length}`)
    }
    return { h, contextMessages: toV2History(h.history) }
}

async function enterV2ExpansionTransaction(
    t: TestContext,
    h: Awaited<ReturnType<typeof createHousekeepingHarness>>,
    contextMessages: V2Message[],
    options: Pick<V2HarnessOptions, "sessionInfo" | "allowSubAgents"> = {},
) {
    const suffix = nextV2FixtureSuffix()
    const entry = {
        messageID: `msg_native_expand_entry_${suffix}`,
        callID: `call_native_expand_entry_${suffix}`,
    }
    pushV2RunningCall(
        contextMessages,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        ...options,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)
    return { v2Harness, entry }
}

test("v2 expand_block registers the shared schema, description, codemode and result", async (t) => {
    const { h, contextMessages } = await seedV2ExpansionCommittedBlock(t)
    const { v2Harness } = await enterV2ExpansionTransaction(t, h, contextMessages)
    const definition = v2Harness.requiredTool("expand_block")
    assert.equal(definition.input?.type, "object")
    assert.equal(definition.input?.additionalProperties, false)
    assert.deepEqual([...(definition.input?.required ?? [])].sort(), ["blockId", "endId"])
    assert.deepEqual(Object.keys(definition.input?.properties ?? {}).sort(), ["blockId", "endId"])
    assert.equal(definition.input?.properties?.blockId?.type, "number")
    assert.equal(definition.input?.properties?.endId?.type, "string")
    assert.equal(definition.options?.codemode, false)
    assert.equal(definition.description, EXPAND_BLOCK_DESCRIPTION)

    const result = await recordV2ToolResult(
        v2Harness,
        "expand_block",
        { blockId: 1, endId: "m0003" },
        {
            messageID: "msg_native_expand_register",
            callID: "call_native_expand_register",
        },
    )
    assert.equal(
        result,
        "Expanded block 1 range to m0003. Use edit_summary or append_summary to update its summary. Complete all intended compression and edits across every affected block before calling leave_housekeeping once for the whole maintenance pass.",
    )
    const draft = await blockWithStagedChanges(h.sessionID)
    assert.equal(draft.block.endId, "m0003")
    assert.ok(draft.block.effectiveMessageIds.includes("msg_source_3"))
})

test("v2 expand_block accumulates distinct draft coverage while committed coverage and end stay unchanged", async (t) => {
    const { h, contextMessages } = await seedV2ExpansionCommittedBlock(t)
    const { v2Harness } = await enterV2ExpansionTransaction(t, h, contextMessages)
    const committedBefore = await persistedBlockById(h.sessionID)

    await recordV2ToolResult(
        v2Harness,
        "expand_block",
        { blockId: 1, endId: "m0003" },
        {
            messageID: "msg_native_expand_accumulate_first",
            callID: "call_native_expand_accumulate_first",
            created: 20,
        },
    )
    const firstDraft = await blockWithStagedChanges(h.sessionID)
    assert.equal(firstDraft.block.endId, "m0003")
    assert.ok(firstDraft.block.effectiveMessageIds.includes("msg_source_3"))
    assert.equal(firstDraft.block.effectiveMessageIds.includes("msg_source_4"), false)
    assert.deepEqual([...firstDraft.addedMessageIds].sort(), ["msg_source_3"])
    assert.equal((await persistedBlockById(h.sessionID))?.endId, committedBefore?.endId)
    assert.deepEqual(
        (await persistedBlockById(h.sessionID))?.effectiveMessageIds,
        committedBefore?.effectiveMessageIds,
    )

    await recordV2ToolResult(
        v2Harness,
        "expand_block",
        { blockId: 1, endId: "m0004" },
        {
            messageID: "msg_native_expand_accumulate_second",
            callID: "call_native_expand_accumulate_second",
            created: 30,
        },
    )
    const secondDraft = await blockWithStagedChanges(h.sessionID)
    assert.equal(secondDraft.block.endId, "m0004")
    for (const messageId of ["msg_source_1", "msg_source_2", "msg_source_3", "msg_source_4"]) {
        assert.ok(secondDraft.block.effectiveMessageIds.includes(messageId))
    }
    assert.equal(
        new Set(secondDraft.block.effectiveMessageIds).size,
        secondDraft.block.effectiveMessageIds.length,
    )
    assert.deepEqual([...secondDraft.addedMessageIds].sort(), ["msg_source_3", "msg_source_4"])
    assert.equal((await persistedBlockById(h.sessionID))?.endId, committedBefore?.endId)
    assert.deepEqual(
        (await persistedBlockById(h.sessionID))?.effectiveMessageIds,
        committedBefore?.effectiveMessageIds,
    )
})

test("v2 expand_block publishes coverage and one edited version at forced leave for a fresh setup", async (t) => {
    const { h, contextMessages } = await seedV2ExpansionCommittedBlock(t)
    const { v2Harness } = await enterV2ExpansionTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "expand_block",
        { blockId: 1, endId: "m0004" },
        {
            messageID: "msg_native_expand_publish_expand",
            callID: "call_native_expand_publish_expand",
            created: 20,
        },
    )
    await recordV2ToolResult(
        v2Harness,
        "append_summary",
        { blockId: 1, text: " Expanded detail." },
        {
            messageID: "msg_native_expand_publish_append",
            callID: "call_native_expand_publish_append",
            created: 30,
        },
    )
    const before = await persistedBlockById(h.sessionID)
    assert.equal(before?.endId, "m0002")
    assert.equal(before?.activeVersionIndex, 1)
    assert.deepEqual(before?.summaryVersions, [])

    const leave = {
        messageID: "msg_native_expand_publish_leave",
        callID: "call_native_expand_publish_leave",
    }
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    assert.match(receipt, /Housekeeping complete/)
    assert.match(receipt, /b1 v2/)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        { text: receipt, created: 40 },
    )

    const committed = await persistedBlockById(h.sessionID)
    assert.equal(committed?.endId, "m0004")
    for (const messageId of ["msg_source_1", "msg_source_2", "msg_source_3", "msg_source_4"]) {
        assert.ok(committed?.effectiveMessageIds.includes(messageId))
    }
    assert.equal(committed?.activeVersionIndex, 2)
    assert.deepEqual(committed?.summaryVersions, ["Parser findings. Expanded detail."])
    assert.equal(committed?.pendingEditBuffer, undefined)
    assert.equal(committed?.pendingExpandedMessageIds, undefined)

    const projectionSource = [
        {
            id: "msg_source_1",
            role: "user",
            content: [{ type: "text", text: "Original covered user" }],
        },
        {
            id: "msg_source_3",
            role: "user",
            content: [{ type: "text", text: "Expanded covered user" }],
        },
        {
            id: "msg_source_4",
            role: "assistant",
            content: [
                { type: "reasoning", text: "Expanded covered reasoning" },
                { type: "tool-call", id: "call_expanded_projection", name: "read", input: {} },
            ],
        },
        {
            role: "tool",
            content: [
                {
                    type: "tool-result",
                    id: "call_expanded_projection",
                    name: "read",
                    result: { type: "text", value: "Expanded covered result" },
                },
            ],
        },
    ]
    const checkProjection = async (host: typeof v2Harness) => {
        const request = {
            sessionID: h.sessionID,
            messages: structuredClone(projectionSource),
            options: {},
        }
        await host.projectContext(request)
        assert.equal(
            request.messages.filter((message) => message.id?.startsWith("msg_dcp_block_")).length,
            1,
        )
        assert.equal(
            request.messages.some((message) =>
                projectionSource.some(
                    (source) => source.id !== undefined && source.id === message.id,
                ),
            ),
            false,
        )
        assert.equal(request.messages[0]?.role, "user")
        assert.match(JSON.stringify(request.messages), /Parser findings\. Expanded detail\./)
        assert.doesNotMatch(
            JSON.stringify(request.messages),
            /Expanded covered|Original covered|call_expanded_projection/,
        )
    }
    await checkProjection(v2Harness)

    const fresh = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: v2Harness.getContext(),
    })
    const listing = await fresh.execute("fetch_summary_versions", { blockId: 1 })
    assert.match(listing, /Active version: v2 \(rewrite\)/)
    assert.match(listing, /2 version\(s\) available/)
    assert.doesNotMatch(listing, /Pending edit buffer/)
    assert.equal(
        await fresh.execute("fetch_summary_versions", { blockId: 1, version: 2 }),
        "Block #1 — Parser\nv2 (rewrite):\n\nParser findings. Expanded detail.",
    )
    fresh.setContext(
        v2Harness.getContext().filter((message) => message.id !== committed?.compressMessageId),
    )
    await checkProjection(fresh)
})

test("v2 expand_block retries the same message and call without reapplying a differing endpoint, including restart", async (t) => {
    const { h, contextMessages } = await seedV2ExpansionCommittedBlock(t)
    const { v2Harness } = await enterV2ExpansionTransaction(t, h, contextMessages)
    const retry = {
        messageID: "msg_native_expand_retry",
        callID: "call_native_expand_retry",
    }
    const firstResult = await recordV2ToolResult(
        v2Harness,
        "expand_block",
        { blockId: 1, endId: "m0003" },
        retry,
    )
    assert.match(firstResult, /range to m0003/)
    await recordV2ToolResult(
        v2Harness,
        "expand_block",
        { blockId: 1, endId: "m0004" },
        {
            messageID: "msg_native_expand_retry_distinct",
            callID: "call_native_expand_retry_distinct",
            created: 30,
        },
    )
    const afterDistinct = await blockWithStagedChanges(h.sessionID)
    assert.equal(afterDistinct.block.endId, "m0004")
    assert.ok(afterDistinct.block.effectiveMessageIds.includes("msg_source_4"))

    assert.equal(
        await v2Harness.execute("expand_block", { blockId: 1, endId: "m0004" }, retry),
        firstResult,
    )
    assert.deepEqual(await blockWithStagedChanges(h.sessionID), afterDistinct)

    const fresh = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: v2Harness.getContext(),
    })
    assert.equal(
        await fresh.execute("expand_block", { blockId: 1, endId: "m0003" }, retry),
        firstResult,
    )
    assert.deepEqual(await blockWithStagedChanges(h.sessionID), afterDistinct)
})

test("v2 expand_block requires an active housekeeping transaction and then recovers", async (t) => {
    const { h, contextMessages } = await seedV2ExpansionCommittedBlock(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    const committedBefore = await persistedBlockById(h.sessionID)

    await assert.rejects(
        v2Harness.execute(
            "expand_block",
            { blockId: 1, endId: "m0003" },
            { messageID: "msg_native_expand_no_entry", callID: "call_native_expand_no_entry" },
        ),
        /enter_housekeeping|before making/i,
    )
    assert.deepEqual(await persistedBlockById(h.sessionID), committedBefore)

    const suffix = nextV2FixtureSuffix()
    const entry = {
        messageID: `msg_native_expand_recovery_entry_${suffix}`,
        callID: `call_native_expand_recovery_entry_${suffix}`,
    }
    const recoveryContext = v2Harness.getContext()
    pushV2RunningCall(
        recoveryContext,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const recovered = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: recoveryContext,
    })
    await recovered.execute("enter_housekeeping", {}, entry)
    await recordV2ToolResult(
        recovered,
        "expand_block",
        { blockId: 1, endId: "m0003" },
        {
            messageID: "msg_native_expand_recovery_expand",
            callID: "call_native_expand_recovery_expand",
        },
    )
    assert.equal((await blockWithStagedChanges(h.sessionID)).block.endId, "m0003")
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
    test(`v2 expand_block rejects ${name} and preserves draft coverage, summary edits and recovery`, async (t) => {
        const { h, contextMessages } = await seedV2ExpansionCommittedBlock(t)
        const { v2Harness } = await enterV2ExpansionTransaction(t, h, contextMessages)
        await recordV2ToolResult(
            v2Harness,
            "expand_block",
            { blockId: 1, endId: "m0003" },
            {
                messageID: `msg_native_expand_invalid_first_${name}`,
                callID: `call_native_expand_invalid_first_${name}`,
            },
        )
        await recordV2ToolResult(
            v2Harness,
            "append_summary",
            { blockId: 1, text: " Keep staged details." },
            {
                messageID: `msg_native_expand_invalid_append_${name}`,
                callID: `call_native_expand_invalid_append_${name}`,
                created: 20,
            },
        )
        const draftBefore = await blockWithStagedChanges(h.sessionID)
        const committedBefore = await persistedBlockById(h.sessionID)
        const versionsBefore = await v2Harness.execute("fetch_summary_versions", { blockId: 1 })

        await assert.rejects(
            v2Harness.execute("expand_block", args, {
                messageID: `msg_native_expand_invalid_call_${name}`,
                callID: `call_native_expand_invalid_call_${name}`,
            }),
            error,
        )
        assert.deepEqual(await blockWithStagedChanges(h.sessionID), draftBefore)
        assert.deepEqual(await persistedBlockById(h.sessionID), committedBefore)
        assert.equal(
            await v2Harness.execute("fetch_summary_versions", { blockId: 1 }),
            versionsBefore,
        )

        await recordV2ToolResult(
            v2Harness,
            "expand_block",
            { blockId: 1, endId: "m0004" },
            {
                messageID: `msg_native_expand_invalid_recover_${name}`,
                callID: `call_native_expand_invalid_recover_${name}`,
                created: 30,
            },
        )
        const leave = {
            messageID: `msg_native_expand_invalid_leave_${name}`,
            callID: `call_native_expand_invalid_leave_${name}`,
        }
        const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
        v2Harness.appendToolCall(
            leave.messageID,
            leave.callID,
            "leave_housekeeping",
            { force: true },
            { text: receipt, created: 40 },
        )
        const committed = await persistedBlockById(h.sessionID)
        assert.equal(committed?.endId, "m0004")
        for (const messageId of ["msg_source_1", "msg_source_2", "msg_source_3", "msg_source_4"]) {
            assert.ok(committed?.effectiveMessageIds.includes(messageId))
        }
        assert.equal(committed?.activeVersionIndex, 2)
        assert.deepEqual(committed?.summaryVersions, ["Parser findings. Keep staged details."])
    })
}

test("v2 expand_block rejects overlap with another committed active block and preserves both drafts", async (t) => {
    const { h, contextMessages } = await seedV2ExpansionCommittedBlock(t, {
        second: {
            summary: "Documented API findings.",
            startId: "m0003",
            endId: "m0004",
        },
    })
    const { v2Harness } = await enterV2ExpansionTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "append_summary",
        { blockId: 1, text: " Retained pending detail." },
        {
            messageID: "msg_native_expand_overlap_append",
            callID: "call_native_expand_overlap_append",
        },
    )
    const firstDraftBefore = await blockWithStagedChanges(h.sessionID, 1)
    const secondDraftBefore = await blockWithStagedChanges(h.sessionID, 2)
    const firstCommittedBefore = await persistedBlockById(h.sessionID, 1)
    const secondCommittedBefore = await persistedBlockById(h.sessionID, 2)

    await assert.rejects(
        v2Harness.execute(
            "expand_block",
            { blockId: 1, endId: "m0003" },
            {
                messageID: "msg_native_expand_overlap_reject",
                callID: "call_native_expand_overlap_reject",
            },
        ),
        /overlap/i,
    )
    assert.deepEqual(await blockWithStagedChanges(h.sessionID, 1), firstDraftBefore)
    assert.deepEqual(await blockWithStagedChanges(h.sessionID, 2), secondDraftBefore)
    assert.deepEqual(await persistedBlockById(h.sessionID, 1), firstCommittedBefore)
    assert.deepEqual(await persistedBlockById(h.sessionID, 2), secondCommittedBefore)

    const leave = {
        messageID: "msg_native_expand_overlap_leave",
        callID: "call_native_expand_overlap_leave",
    }
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        { text: receipt, created: 30 },
    )
    const firstCommitted = await persistedBlockById(h.sessionID, 1)
    const secondCommitted = await persistedBlockById(h.sessionID, 2)
    assert.equal(firstCommitted?.endId, "m0002")
    assert.deepEqual(firstCommitted?.summaryVersions, ["Parser findings. Retained pending detail."])
    assert.equal(secondCommitted?.endId, "m0004")
    assert.deepEqual(secondCommitted, secondCommittedBefore)
})

test("v2 expand_block preserves existing covered IDs when the endpoint moves earlier", async (t) => {
    const { h, contextMessages } = await seedV2ExpansionCommittedBlock(t, {
        endId: "m0004",
    })
    const { v2Harness } = await enterV2ExpansionTransaction(t, h, contextMessages)
    const committedBefore = await persistedBlockById(h.sessionID)
    assert.equal(committedBefore?.endId, "m0004")

    await recordV2ToolResult(
        v2Harness,
        "expand_block",
        { blockId: 1, endId: "m0002" },
        {
            messageID: "msg_native_expand_earlier",
            callID: "call_native_expand_earlier",
        },
    )
    const draft = await blockWithStagedChanges(h.sessionID)
    assert.equal(draft.block.endId, "m0002")
    for (const messageId of ["msg_source_1", "msg_source_2", "msg_source_3", "msg_source_4"]) {
        assert.ok(draft.block.effectiveMessageIds.includes(messageId))
    }
    assert.deepEqual(draft.addedMessageIds, [])
    assert.equal((await persistedBlockById(h.sessionID))?.endId, "m0004")

    const leave = {
        messageID: "msg_native_expand_earlier_leave",
        callID: "call_native_expand_earlier_leave",
    }
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        { text: receipt, created: 30 },
    )
    const committed = await persistedBlockById(h.sessionID)
    assert.equal(committed?.endId, "m0002")
    for (const messageId of ["msg_source_1", "msg_source_2", "msg_source_3", "msg_source_4"]) {
        assert.ok(committed?.effectiveMessageIds.includes(messageId))
    }
})

test("v2 expand_block keeps two sessions' draft coverage isolated in one setup", async (t) => {
    const firstSessionID = `ses_native_expand_isolated_first_${randomUUID()}`
    const first = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(firstSessionID),
    })
    await commitBlock(first)
    const secondSessionID = `ses_native_expand_isolated_second_${randomUUID()}`
    const second = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(secondSessionID),
    })
    await commitBlock(second)
    const firstContext = toV2History(first.history)
    const secondContext = toV2History(second.history)
    const firstEntry = {
        messageID: "msg_native_expand_isolated_first_entry",
        callID: "call_native_expand_isolated_first_entry",
    }
    const secondEntry = {
        messageID: "msg_native_expand_isolated_second_entry",
        callID: "call_native_expand_isolated_second_entry",
    }
    pushV2RunningCall(
        firstContext,
        first.sessionID,
        firstEntry.messageID,
        firstEntry.callID,
        "enter_housekeeping",
    )
    pushV2RunningCall(
        secondContext,
        second.sessionID,
        secondEntry.messageID,
        secondEntry.callID,
        "enter_housekeeping",
    )

    const v2Harness = await createV2Harness(t, {
        root: first.root,
        sessionID: first.sessionID,
        contextMessages: firstContext,
    })
    v2Harness.setContextFor(second.sessionID, secondContext)
    v2Harness.setSessionInfoFor(first.sessionID, { id: first.sessionID })
    v2Harness.setSessionInfoFor(second.sessionID, { id: second.sessionID })

    await v2Harness.execute("enter_housekeeping", {}, firstEntry)
    await v2Harness.execute(
        "enter_housekeeping",
        {},
        {
            ...secondEntry,
            sessionID: second.sessionID,
        },
    )
    await recordV2ToolResult(
        v2Harness,
        "expand_block",
        { blockId: 1, endId: "m0003" },
        {
            messageID: "msg_native_expand_isolated_first_expand",
            callID: "call_native_expand_isolated_first_expand",
            created: 20,
        },
    )
    await recordV2ToolResult(
        v2Harness,
        "expand_block",
        { blockId: 1, endId: "m0004" },
        {
            messageID: "msg_native_expand_isolated_second_expand",
            callID: "call_native_expand_isolated_second_expand",
            sessionID: second.sessionID,
            created: 20,
        },
    )

    const firstDraft = await blockWithStagedChanges(first.sessionID)
    const secondDraft = await blockWithStagedChanges(second.sessionID)
    assert.equal(firstDraft.block.endId, "m0003")
    assert.ok(firstDraft.block.effectiveMessageIds.includes("msg_source_3"))
    assert.equal(firstDraft.block.effectiveMessageIds.includes("msg_source_4"), false)
    assert.equal(secondDraft.block.endId, "m0004")
    assert.ok(secondDraft.block.effectiveMessageIds.includes("msg_source_4"))
    assert.equal(secondDraft.block.effectiveMessageIds.includes("msg_source_3"), true)

    const firstLeave = {
        messageID: "msg_native_expand_isolated_first_leave",
        callID: "call_native_expand_isolated_first_leave",
    }
    const firstReceipt = await v2Harness.execute("leave_housekeeping", { force: true }, firstLeave)
    v2Harness.appendToolCall(
        firstLeave.messageID,
        firstLeave.callID,
        "leave_housekeeping",
        { force: true },
        { text: firstReceipt, created: 30 },
    )
    const secondLeave = {
        messageID: "msg_native_expand_isolated_second_leave",
        callID: "call_native_expand_isolated_second_leave",
        sessionID: second.sessionID,
    }
    const secondReceipt = await v2Harness.execute(
        "leave_housekeeping",
        { force: true },
        secondLeave,
    )
    v2Harness.appendToolCall(
        secondLeave.messageID,
        secondLeave.callID,
        "leave_housekeeping",
        { force: true },
        { sessionID: second.sessionID, text: secondReceipt, created: 30 },
    )

    const firstCommitted = await persistedBlockById(first.sessionID)
    const secondCommitted = await persistedBlockById(second.sessionID)
    assert.equal(firstCommitted?.endId, "m0003")
    assert.equal(firstCommitted?.effectiveMessageIds.includes("msg_source_4"), false)
    assert.equal(secondCommitted?.endId, "m0004")
    assert.equal(secondCommitted?.effectiveMessageIds.includes("msg_source_3"), true)
})

test("v2 expand_block asserts permission before any session read and reports its v2 source", async (t) => {
    const { h, contextMessages } = await seedV2ExpansionCommittedBlock(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        assertError: new Error("permission denied"),
    })
    const messageID = "msg_native_expand_permission"
    const callID = "call_native_expand_permission"
    v2Harness.requiredTool("expand_block")

    let returned: unknown
    await assert.rejects(async () => {
        returned = await v2Harness.execute(
            "expand_block",
            { blockId: 1, endId: "m0003" },
            { messageID, callID },
        )
    }, /permission|denied/i)
    assert.equal(returned, undefined)
    assert.equal(v2Harness.context.mock.callCount(), 0)
    assert.equal(v2Harness.get.mock.callCount(), 0)
    assert.deepEqual(v2Harness.assertPermission.mock.calls.at(-1)?.arguments[0], {
        sessionID: h.sessionID,
        agent: "assistant",
        action: "expand_block",
        resources: ["*"],
        source: { type: "tool", messageID, id: callID },
    })
})

test("v2 expand_block propagates history and metadata read failures", async (t) => {
    const { h, contextMessages } = await seedV2ExpansionCommittedBlock(t)

    const historyFailure = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        contextError: new Error("v2 history read failed"),
    })
    assert.ok(historyFailure.tool("expand_block"))
    await assert.rejects(
        historyFailure.execute("expand_block", { blockId: 1, endId: "m0003" }),
        /history/i,
    )

    const metadataFailure = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        getError: new Error("v2 session metadata read failed"),
    })
    assert.ok(metadataFailure.tool("expand_block"))
    await assert.rejects(
        metadataFailure.execute("expand_block", { blockId: 1, endId: "m0003" }),
        /metadata/i,
    )
})

test("v2 expand_block follows the subagent policy", async (t) => {
    const { h, contextMessages } = await seedV2ExpansionCommittedBlock(t)
    const sessionInfo = { id: h.sessionID, parentID: "msg_parent_session" }

    const disallowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        sessionInfo,
        allowSubAgents: false,
    })
    assert.ok(disallowed.tool("expand_block"))
    await assert.rejects(
        disallowed.execute(
            "expand_block",
            { blockId: 1, endId: "m0003" },
            {
                messageID: "msg_native_expand_subagent_denied",
                callID: "call_native_expand_subagent_denied",
            },
        ),
        /subagent|sub-agent|parent/i,
    )

    const { v2Harness } = await enterV2ExpansionTransaction(t, h, contextMessages, {
        sessionInfo,
        allowSubAgents: true,
    })
    await recordV2ToolResult(
        v2Harness,
        "expand_block",
        { blockId: 1, endId: "m0003" },
        {
            messageID: "msg_native_expand_subagent_allowed",
            callID: "call_native_expand_subagent_allowed",
        },
    )
    assert.equal((await blockWithStagedChanges(h.sessionID)).block.endId, "m0003")
})

test("v2 expand_block is omitted by DCP deny and disabled setup with an allow control", async (t) => {
    const { h, contextMessages } = await seedV2ExpansionCommittedBlock(t)

    const allowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    assert.ok(allowed.tool("expand_block"))

    const denied = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        compressPermission: "deny",
    })
    assert.equal(denied.tool("expand_block"), undefined)

    const disabled = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        enabled: false,
    })
    assert.equal(disabled.tool("expand_block"), undefined)
    assert.deepEqual(disabled.definitions, [])
})

function v2RecallToolMessage(
    sessionID: string,
    messageID: string,
    tool: string,
    callID: string,
    output: string,
): WithParts {
    const message = ordinaryMessage(sessionID, messageID, "assistant", "")
    message.parts = [
        {
            id: `${messageID}-tool`,
            messageID,
            sessionID,
            type: "tool",
            tool,
            callID,
            state: {
                status: "completed",
                input: { filePath: "token.ts" },
                output,
                title: tool,
                metadata: {},
                time: { start: 1, end: 2 },
            },
        },
    ]
    return message
}

function v2RecallMessages(sessionID: string, prefix = "RECALL"): WithParts[] {
    return [
        ordinaryMessage(
            sessionID,
            "msg_recall_1",
            "user",
            `${prefix}_USER_TEXT Fix the auth bug token origin.`,
        ),
        ordinaryMessage(
            sessionID,
            "msg_recall_2",
            "assistant",
            `${prefix}_ASSISTANT_TEXT established the parser boundary.`,
        ),
        ordinaryMessage(
            sessionID,
            "msg_recall_3",
            "user",
            `${prefix}_OUTSIDE_MARKER database connection pool.`,
        ),
        ordinaryMessage(
            sessionID,
            "msg_recall_4",
            "assistant",
            `${prefix}_BETA_TEXT applied the expiry fix to token.`,
        ),
        v2RecallToolMessage(
            sessionID,
            "msg_recall_5",
            "read",
            "call_recall_read",
            `${prefix}_TOOL_OUTPUT export function validateToken...`,
        ),
        ordinaryMessage(sessionID, "msg_recall_6", "user", `${prefix}_TRAILING_MARKER follow-up.`),
    ]
}

function v2TextMessage(
    messageID: string,
    role: "user" | "assistant",
    text: string,
    created = 5,
): V2Message {
    if (role === "user") return { id: messageID, type: "user", text, time: { created } }
    return {
        id: messageID,
        type: "assistant",
        agent: "assistant",
        model: { providerID: "test", id: "test" },
        content: [{ type: "text", text }],
        time: { created },
    }
}

async function seedV2RecallFixture(
    t: TestContext,
    options: { prefix?: string; blocks?: boolean } = {},
) {
    const prefix = options.prefix ?? "RECALL"
    const sessionID = `ses_native_recall_${randomUUID()}`
    const h = await createHousekeepingHarness(t, {
        messages: v2RecallMessages(sessionID, prefix),
    })
    if (options.blocks !== false) {
        await h.enter()
        await stageBlock(h, `${prefix}_BLOCK_ONE_SUMMARY`, "m0001", "m0002")
        await stageBlock(h, `${prefix}_BLOCK_TWO_SUMMARY`, "m0004", "m0005")
        await h.leave()
        addOrdinaryWorkAfterLeave(h, `recall-leave-work-${h.history.length}`)
    }
    return { prefix, h, contextMessages: toV2History(h.history) }
}

async function enterV2RecallTransaction(
    t: TestContext,
    h: Awaited<ReturnType<typeof createHousekeepingHarness>>,
    contextMessages: V2Message[],
    options: Pick<V2HarnessOptions, "sessionInfo" | "allowSubAgents"> = {},
) {
    const suffix = nextV2FixtureSuffix()
    const entry = {
        messageID: `msg_native_recall_entry_${suffix}`,
        callID: `call_native_recall_entry_${suffix}`,
    }
    pushV2RunningCall(
        contextMessages,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        ...options,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)
    return { v2Harness, entry }
}

async function persistedHousekeepingOperationCount(sessionID: string): Promise<number> {
    const { staging } = await loadActiveHousekeeping(sessionID)
    return staging.operations.length
}

test("v2 recall_compressed registers the shared schema, runtime description, codemode and result", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    const definition = v2Harness.requiredTool("recall_compressed")
    assert.equal(definition.input?.type, "object")
    assert.equal(definition.input?.additionalProperties, false)
    assert.deepEqual([...(definition.input?.required ?? [])], ["action"])
    assert.deepEqual(Object.keys(definition.input?.properties ?? {}).sort(), [
        "action",
        "blockId",
        "blockIdEnd",
        "blockIdStart",
        "messageId",
        "messageIdEnd",
        "messageIdStart",
        "query",
        "role",
    ])
    assert.deepEqual(definition.input?.properties?.action?.enum, ["get", "search"])
    assert.deepEqual(definition.input?.properties?.role?.enum, ["user", "assistant"])
    assert.equal(definition.input?.properties?.role?.type, "string")
    for (const key of ["blockId", "blockIdStart", "blockIdEnd"])
        assert.equal(definition.input?.properties?.[key]?.type, "number", key)
    for (const key of ["messageId", "messageIdStart", "messageIdEnd", "query"])
        assert.equal(definition.input?.properties?.[key]?.type, "string", key)
    assert.equal(definition.options?.codemode, false)
    assert.equal(definition.description, RECALL_COMPRESSED + RECALL_FORMAT_EXTENSION)

    const result = await v2Harness.execute("recall_compressed", {
        action: "get",
        messageId: "m0001",
    })
    assert.match(result, /^Message m0001 — 1 message\(s\), ~/)
    assert.match(result, /RECALL_USER_TEXT/)
    assert.doesNotMatch(result, /BLOCK_ONE_SUMMARY/)
})

test("v2 recall_compressed uses the configured runtime description", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)
    const overrideDir = join(h.root, ".opencode", "dcp-prompts", "overrides")
    await mkdir(overrideDir, { recursive: true })
    await writeFile(join(overrideDir, "recall.md"), "Configured recall instructions.\n")

    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        customPrompts: true,
    })
    const definition = v2Harness.requiredTool("recall_compressed")
    assert.match(definition.description, /Configured recall instructions\./)
    assert.match(definition.description, /THE FORMAT OF RECALL_COMPRESSED/)
    assert.doesNotMatch(definition.description, /lets you retrieve original messages/)
})

test("v2 recall_compressed gets original user and assistant text instead of the summary", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    const user = await v2Harness.execute("recall_compressed", { action: "get", messageId: "m0001" })
    assert.match(user, /--- user ---/)
    assert.match(user, /RECALL_USER_TEXT Fix the auth bug token origin\./)
    assert.doesNotMatch(user, /BLOCK_ONE_SUMMARY/)

    const assistant = await v2Harness.execute("recall_compressed", {
        action: "get",
        messageId: "m0002",
    })
    assert.match(assistant, /--- assistant ---/)
    assert.match(assistant, /RECALL_ASSISTANT_TEXT established the parser boundary\./)
    assert.doesNotMatch(assistant, /BLOCK_ONE_SUMMARY/)
})

test("v2 recall_compressed retrieves and searches v2 tool text content", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    const get = await v2Harness.execute("recall_compressed", { action: "get", messageId: "m0005" })
    assert.match(get, /\[tool:read\] RECALL_TOOL_OUTPUT export function validateToken/)
    assert.doesNotMatch(get, /RECALL_USER_TEXT|RECALL_BETA_TEXT/)

    const search = await v2Harness.execute("recall_compressed", {
        action: "search",
        query: "TOOL_OUTPUT",
        blockId: 2,
    })
    assert.match(search, /Found 1 match/)
    assert.match(search, /RECALL_TOOL_OUTPUT/)
    assert.doesNotMatch(search, /RECALL_USER_TEXT|RECALL_OUTSIDE_MARKER/)
    const assistantSearch = await v2Harness.execute("recall_compressed", {
        action: "search",
        query: "TOOL_OUTPUT",
        blockId: 2,
        role: "assistant",
    })
    assert.match(assistantSearch, /Found 1 match/)
    const userSearch = await v2Harness.execute("recall_compressed", {
        action: "search",
        query: "TOOL_OUTPUT",
        blockId: 2,
        role: "user",
    })
    assert.match(userSearch, /No matches found/)
})

test("v2 recall_compressed returns inclusive message ranges in original order", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    const result = await v2Harness.execute("recall_compressed", {
        action: "get",
        messageIdStart: "m0001",
        messageIdEnd: "m0003",
    })
    assert.match(result, /Messages m0001 → m0003 — 3 message\(s\)/)
    const userIndex = result.indexOf("RECALL_USER_TEXT")
    const assistantIndex = result.indexOf("RECALL_ASSISTANT_TEXT")
    const outsideIndex = result.indexOf("RECALL_OUTSIDE_MARKER")
    assert.ok(userIndex >= 0 && assistantIndex > userIndex && outsideIndex > assistantIndex)
    assert.doesNotMatch(result, /RECALL_BETA_TEXT|RECALL_TRAILING_MARKER/)
})

for (const scenario of [
    {
        title: "a missing message reference",
        input: { action: "get", messageId: "m9999" },
        error: /not found/i,
    },
    {
        title: "a prohibited block target",
        input: { action: "get", blockId: 1 },
        error: /Cannot use blockId/,
    },
    {
        title: "a missing selector",
        input: { action: "get" },
        error: /Provide a messageId/,
    },
    {
        title: "an incomplete message range",
        input: { action: "get", messageIdStart: "m0001" },
        error: /Provide a messageId/,
    },
]) {
    test(`v2 recall_compressed get rejects ${scenario.title}`, async (t) => {
        const { h, contextMessages } = await seedV2RecallFixture(t)
        const v2Harness = await createV2Harness(t, {
            root: h.root,
            sessionID: h.sessionID,
            contextMessages,
        })
        await assert.rejects(v2Harness.execute("recall_compressed", scenario.input), scenario.error)
    })
}

for (const scenario of [
    {
        title: "the default compressed coverage",
        input: { action: "search", query: "." },
        included: [
            "RECALL_USER_TEXT",
            "RECALL_ASSISTANT_TEXT",
            "RECALL_BETA_TEXT",
            "RECALL_TOOL_OUTPUT",
        ],
        excluded: ["RECALL_OUTSIDE_MARKER", "RECALL_TRAILING_MARKER"],
        count: /Found 4 match/,
    },
    {
        title: "a single block",
        input: { action: "search", query: ".", blockId: 1 },
        included: ["RECALL_USER_TEXT", "RECALL_ASSISTANT_TEXT"],
        excluded: ["RECALL_BETA_TEXT", "RECALL_TOOL_OUTPUT", "RECALL_OUTSIDE_MARKER"],
        count: /Found 2 match/,
    },
    {
        title: "a paired block range",
        input: { action: "search", query: ".", blockIdStart: 1, blockIdEnd: 2 },
        included: [
            "RECALL_USER_TEXT",
            "RECALL_ASSISTANT_TEXT",
            "RECALL_BETA_TEXT",
            "RECALL_TOOL_OUTPUT",
        ],
        excluded: ["RECALL_OUTSIDE_MARKER", "RECALL_TRAILING_MARKER"],
        count: /Found 4 match/,
    },
    {
        title: "a message range",
        input: {
            action: "search",
            query: ".",
            messageIdStart: "m0001",
            messageIdEnd: "m0003",
        },
        included: ["RECALL_USER_TEXT", "RECALL_ASSISTANT_TEXT", "RECALL_OUTSIDE_MARKER"],
        excluded: ["RECALL_BETA_TEXT", "RECALL_TOOL_OUTPUT", "RECALL_TRAILING_MARKER"],
        count: /Found 3 match/,
    },
]) {
    test(`v2 recall_compressed search covers ${scenario.title}`, async (t) => {
        const { h, contextMessages } = await seedV2RecallFixture(t)
        const v2Harness = await createV2Harness(t, {
            root: h.root,
            sessionID: h.sessionID,
            contextMessages,
        })
        const result = await v2Harness.execute("recall_compressed", scenario.input)
        assert.match(result, scenario.count)
        for (const marker of scenario.included) assert.ok(result.includes(marker), marker)
        for (const marker of scenario.excluded) assert.equal(result.includes(marker), false, marker)
    })
}

test("v2 recall_compressed search matches regex patterns case-insensitively", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    const result = await v2Harness.execute("recall_compressed", {
        action: "search",
        query: "recall_(assistant|nonexistent)_text",
    })
    assert.match(result, /Found 1 match/)
    assert.match(result, /RECALL_ASSISTANT_TEXT/)
})

test("v2 recall_compressed search reports no matches", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    assert.equal(
        await v2Harness.execute("recall_compressed", {
            action: "search",
            query: "RECALL_NO_SUCH_MARKER",
        }),
        "No matches found for the query.",
    )
})

test("v2 recall_compressed search reports no messages without compressed blocks", async (t) => {
    const sessionID = `ses_native_recall_empty_${randomUUID()}`
    const h = await createHousekeepingHarness(t, {
        messages: v2RecallMessages(sessionID, "EMPTY"),
    })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    assert.equal(
        await v2Harness.execute("recall_compressed", { action: "search", query: "." }),
        "No messages to search.",
    )
})

test("v2 recall_compressed search rejects an invalid regex with a nonempty target", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await assert.rejects(
        v2Harness.execute("recall_compressed", { action: "search", query: "[" }),
        /Invalid search pattern/,
    )
})

test("v2 recall_compressed search rejects a missing query", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await assert.rejects(
        v2Harness.execute("recall_compressed", { action: "search" }),
        /Query is required/,
    )
})

test("v2 recall_compressed search rejects an absent block", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await assert.rejects(
        v2Harness.execute("recall_compressed", { action: "search", query: ".", blockId: 99 }),
        /Block 99 not found/,
    )
})

for (const action of ["get", "search"] as const) {
    for (const scenario of [
        {
            title: "a malformed start reference",
            range: { messageIdStart: "x0001", messageIdEnd: "m0002" },
            error: /Invalid message reference/,
        },
        {
            title: "a malformed end reference",
            range: { messageIdStart: "m0001", messageIdEnd: "x0002" },
            error: /Invalid message reference/,
        },
        {
            title: "reversed existing references",
            range: { messageIdStart: "m0004", messageIdEnd: "m0002" },
            error: /reversed/i,
        },
    ]) {
        test(`v2 recall_compressed ${action} rejects ${scenario.title}`, async (t) => {
            const { h, contextMessages } = await seedV2RecallFixture(t)
            const v2Harness = await createV2Harness(t, {
                root: h.root,
                sessionID: h.sessionID,
                contextMessages,
            })
            const input =
                action === "search"
                    ? { action, query: ".", ...scenario.range }
                    : { action, ...scenario.range }
            await assert.rejects(v2Harness.execute("recall_compressed", input), scenario.error)
        })
    }
}

test("v2 recall excludes completed housekeeping interior text and tool output", async (t) => {
    const sessionID = `ses_native_recall_interior_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    await h.enter()
    h.addText("private-recall-note", "HOUSEKEEPING_RECALL_PRIVATE token investigation")
    h.history.push(
        v2RecallToolMessage(
            sessionID,
            "private-recall-tool",
            "read",
            "call_private_recall",
            "HOUSEKEEPING_RECALL_TOOL_PRIVATE output",
        ),
    )
    await h.leave({ force: true })
    h.addText("msg_source_5", "Outside token follow-up.", "user")
    await h.render()
    await h.enter()
    await stageBlock(h, "Cross-boundary ordinary findings.", "m0001", "m0005")
    await h.leave({ force: true })

    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages: toV2History(h.history),
    })
    const range = await v2Harness.execute("recall_compressed", {
        action: "get",
        messageIdStart: "m0001",
        messageIdEnd: "m0005",
    })
    assert.match(range, /Messages m0001 → m0005 — 5 message\(s\)/)
    assert.match(range, /Outside token follow-up\./)
    assert.doesNotMatch(
        range,
        /HOUSEKEEPING_RECALL_PRIVATE|HOUSEKEEPING_RECALL_TOOL_PRIVATE|\[tool:enter_housekeeping\]|\[tool:leave_housekeeping\]/,
    )
    assert.equal(
        await v2Harness.execute("recall_compressed", {
            action: "search",
            query: "HOUSEKEEPING_RECALL",
        }),
        "No matches found for the query.",
    )
})

test("v2 recall restricts active-mode sources to messages captured at entry", async (t) => {
    const sessionID = `ses_native_recall_active_${randomUUID()}`
    const h = await createHousekeepingHarness(t, {
        messages: [
            ordinaryMessage(sessionID, "msg_active_1", "user", "ACTIVE_FIRST inbound."),
            ordinaryMessage(sessionID, "msg_active_2", "assistant", "ACTIVE_SECOND reply."),
            ordinaryMessage(sessionID, "msg_active_3", "user", "ACTIVE_THIRD follow-up."),
        ],
    })
    const contextMessages = toV2History(h.history)
    const suffix = nextV2FixtureSuffix()
    const entry = {
        messageID: `msg_native_recall_active_entry_${suffix}`,
        callID: `call_native_recall_active_entry_${suffix}`,
    }
    pushV2RunningCall(
        contextMessages,
        h.sessionID,
        entry.messageID,
        entry.callID,
        "enter_housekeeping",
    )
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    await v2Harness.execute("enter_housekeeping", {}, entry)
    const live = v2Harness.getContext()
    live.splice(
        2,
        0,
        v2TextMessage("msg_active_post", "user", "POST_ENTRY_SECRET must stay hidden", 25),
    )
    v2Harness.setContext(live)

    for (const input of [
        { action: "get", messageIdStart: "m0001", messageIdEnd: "m0003" },
        {
            action: "search",
            query: ".",
            messageIdStart: "m0001",
            messageIdEnd: "m0003",
        },
    ]) {
        const result = await v2Harness.execute("recall_compressed", input)
        assert.match(result, input.action === "get" ? /3 message\(s\)/ : /Found 3 match/)
        assert.match(result, /ACTIVE_FIRST inbound/)
        assert.match(result, /ACTIVE_THIRD follow-up/)
        assert.doesNotMatch(result, /POST_ENTRY_SECRET/)
    }
})

test("v2 recall sees active expanded draft coverage without changing committed coverage or operations", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)
    const { v2Harness } = await enterV2RecallTransaction(t, h, contextMessages)
    await recordV2ToolResult(
        v2Harness,
        "expand_block",
        { blockId: 1, endId: "m0003" },
        {
            messageID: "msg_native_recall_expand",
            callID: "call_native_recall_expand",
        },
    )

    const committedBefore = await persistedBlockById(h.sessionID, 1)
    assert.equal(committedBefore?.endId, "m0002")
    assert.deepEqual([...(committedBefore?.effectiveMessageIds ?? [])].sort(), [
        "msg_recall_1",
        "msg_recall_2",
    ])
    const draftBefore = await blockWithStagedChanges(h.sessionID, 1)
    assert.equal(draftBefore.block.endId, "m0003")
    const operationsBefore = await persistedHousekeepingOperationCount(h.sessionID)
    assert.ok(operationsBefore > 0)

    const single = await v2Harness.execute("recall_compressed", {
        action: "search",
        query: "RECALL_OUTSIDE_MARKER",
        blockId: 1,
    })
    assert.match(single, /Found 1 match/)
    assert.match(single, /RECALL_OUTSIDE_MARKER/)
    const expanded = await v2Harness.execute("recall_compressed", {
        action: "search",
        query: ".",
        blockId: 1,
    })
    assert.match(expanded, /Found 3 match/)
    assert.doesNotMatch(expanded, /RECALL_BETA_TEXT/)
    const recalled = await v2Harness.execute("recall_compressed", {
        action: "get",
        messageId: "m0003",
    })
    assert.match(recalled, /RECALL_OUTSIDE_MARKER/)

    assert.equal(await persistedHousekeepingOperationCount(h.sessionID), operationsBefore)
    assert.deepEqual(await blockWithStagedChanges(h.sessionID, 1), draftBefore)
    assert.deepEqual(await persistedBlockById(h.sessionID, 1), committedBefore)
})

test("v2 recall retrieves committed content without entering housekeeping", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    const got = await v2Harness.execute("recall_compressed", { action: "get", messageId: "m0001" })
    assert.match(got, /RECALL_USER_TEXT/)
    const searched = await v2Harness.execute("recall_compressed", {
        action: "search",
        query: "RECALL_ASSISTANT_TEXT",
        blockId: 1,
    })
    assert.match(searched, /Found 1 match/)
    assert.match(searched, /RECALL_ASSISTANT_TEXT/)
})

test("v2 recall keeps two sessions isolated in one setup", async (t) => {
    const first = await seedV2RecallFixture(t, { prefix: "FIRST_SESSION" })
    const second = await seedV2RecallFixture(t, { prefix: "SECOND_SESSION" })
    const v2Harness = await createV2Harness(t, {
        root: first.h.root,
        sessionID: first.h.sessionID,
        contextMessages: first.contextMessages,
    })
    v2Harness.setContextFor(second.h.sessionID, second.contextMessages)
    v2Harness.setSessionInfoFor(first.h.sessionID, { id: first.h.sessionID })
    v2Harness.setSessionInfoFor(second.h.sessionID, { id: second.h.sessionID })

    const firstResult = await v2Harness.execute(
        "recall_compressed",
        { action: "search", query: "." },
        { sessionID: first.h.sessionID },
    )
    const secondResult = await v2Harness.execute(
        "recall_compressed",
        { action: "search", query: "." },
        { sessionID: second.h.sessionID },
    )
    assert.match(firstResult, /FIRST_SESSION_USER_TEXT/)
    assert.doesNotMatch(firstResult, /SECOND_SESSION/)
    assert.match(secondResult, /SECOND_SESSION_USER_TEXT/)
    assert.doesNotMatch(secondResult, /FIRST_SESSION/)
})

test("v2 recall asserts permission before any session read and reports its v2 source", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        assertError: new Error("permission denied"),
    })
    const messageID = "msg_native_recall_permission"
    const callID = "call_native_recall_permission"
    v2Harness.requiredTool("recall_compressed")

    await assert.rejects(
        v2Harness.execute(
            "recall_compressed",
            { action: "get", messageId: "m0001" },
            { messageID, callID },
        ),
        /permission|denied/i,
    )
    assert.equal(v2Harness.context.mock.callCount(), 0)
    assert.equal(v2Harness.get.mock.callCount(), 0)
    assert.deepEqual(v2Harness.assertPermission.mock.calls.at(-1)?.arguments[0], {
        sessionID: h.sessionID,
        agent: "assistant",
        action: "recall_compressed",
        resources: ["*"],
        source: { type: "tool", messageID, id: callID },
    })
})

for (const scenario of [
    {
        title: "history",
        options: { contextError: new Error("v2 history read failed") },
        error: /history/i,
    },
    {
        title: "metadata",
        options: { getError: new Error("v2 session metadata read failed") },
        error: /metadata/i,
    },
]) {
    test(`v2 recall propagates ${scenario.title} read failures`, async (t) => {
        const { h, contextMessages } = await seedV2RecallFixture(t)
        const v2Harness = await createV2Harness(t, {
            root: h.root,
            sessionID: h.sessionID,
            contextMessages,
            ...scenario.options,
        })
        assert.ok(v2Harness.tool("recall_compressed"))
        await assert.rejects(
            v2Harness.execute("recall_compressed", { action: "get", messageId: "m0001" }),
            scenario.error,
        )
    })
}

test("v2 recall follows the subagent policy", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)
    const sessionInfo = { id: h.sessionID, parentID: "msg_parent_session" }

    const disallowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        sessionInfo,
        allowSubAgents: false,
    })
    assert.ok(disallowed.tool("recall_compressed"))
    await assert.rejects(
        disallowed.execute("recall_compressed", { action: "get", messageId: "m0001" }),
        /subagent|sub-agent|parent/i,
    )

    const allowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        sessionInfo,
        allowSubAgents: true,
    })
    assert.match(
        await allowed.execute("recall_compressed", { action: "get", messageId: "m0001" }),
        /RECALL_USER_TEXT/,
    )
})

test("v2 recall is omitted by DCP deny and disabled setup with an allow control", async (t) => {
    const { h, contextMessages } = await seedV2RecallFixture(t)

    const allowed = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
    })
    assert.ok(allowed.tool("recall_compressed"))

    const denied = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        compressPermission: "deny",
    })
    assert.equal(denied.tool("recall_compressed"), undefined)

    const disabled = await createV2Harness(t, {
        root: h.root,
        sessionID: h.sessionID,
        contextMessages,
        enabled: false,
    })
    assert.equal(disabled.tool("recall_compressed"), undefined)
    assert.deepEqual(disabled.definitions, [])
})

test("v2 server commands register dcp only when commands and DCP are enabled", async (t) => {
    const sessionID = `ses_server_commands_gate_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })

    const enabled = await createV2Harness(t, {
        root: h.root,
        sessionID,
        contextMessages: toV2History(h.history),
        commandSurface: true,
    })
    const definition = enabled.command("dcp")
    assert.ok(definition, "dcp command must be registered")
    assert.equal(definition.name, "dcp")
    assert.equal(typeof definition.description, "string")
    assert.ok(definition.description.length > 0)
    assert.equal(typeof definition.execute, "function")
    assert.ok(enabled.commandTransform.mock.callCount() > 0)

    const commandsDisabled = await createV2Harness(t, {
        root: h.root,
        sessionID,
        contextMessages: toV2History(h.history),
        commandsEnabled: false,
        commandSurface: true,
    })
    assert.equal(commandsDisabled.command("dcp"), undefined)
    assert.deepEqual(commandsDisabled.commandDefinitions, [])

    const dcpDisabled = await createV2Harness(t, {
        root: h.root,
        sessionID,
        contextMessages: toV2History(h.history),
        enabled: false,
        commandSurface: true,
    })
    assert.equal(dcpDisabled.command("dcp"), undefined)
    assert.deepEqual(dcpDisabled.commandDefinitions, [])
})

test("v2 server commands stats output is queued display-only synthetic without a prompt", async (t) => {
    const sessionID = `ses_server_commands_stats_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID,
        contextMessages: toV2History(h.history),
        commandSurface: true,
    })

    await v2Harness.runCommand("stats")

    assert.equal(v2Harness.synthetic.mock.callCount(), 1)
    const call = v2Harness.synthetic.mock.calls[0]?.arguments[0] as any
    assert.equal(call.sessionID, sessionID)
    assert.match(call.text, /DCP Statistics/)
    assert.match(call.text, /All-time:/)
    assert.equal(call.metadata?.hyperdcp?.displayOnly, true)
    assert.equal(call.description, call.text)
    assert.equal(call.resume, false)
    assert.equal(v2Harness.prompt.mock.callCount(), 0)
    assert.ok(v2Harness.context.mock.callCount() > 0)
    for (const contextCall of v2Harness.context.mock.calls)
        assert.deepEqual(contextCall.arguments[0], { sessionID })
})

test("v2 server commands manual mutation outputs display-only text isolated per session", async (t) => {
    const sessionID = `ses_server_commands_manual_a_${randomUUID()}`
    const otherSessionID = `ses_server_commands_manual_b_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID,
        contextMessages: toV2History(h.history),
        commandSurface: true,
    })
    v2Harness.setContextFor(otherSessionID, toV2History(v2FixtureMessages(otherSessionID)))
    v2Harness.setSessionInfoFor(otherSessionID, { id: otherSessionID, parentID: undefined })

    await v2Harness.runCommand("manual on")
    await v2Harness.runCommand("manual on", { sessionID: otherSessionID })

    assert.equal(v2Harness.synthetic.mock.callCount(), 2)
    const calls = v2Harness.synthetic.mock.calls.map((call) => call.arguments[0] as any)
    assert.equal(calls[0]?.sessionID, sessionID)
    assert.equal(calls[1]?.sessionID, otherSessionID)
    for (const call of calls) {
        assert.match(call.text, /Manual mode is now ON\./)
        assert.equal(call.metadata?.hyperdcp?.displayOnly, true)
        assert.equal(call.resume, false)
    }
    assert.equal(v2Harness.prompt.mock.callCount(), 0)
})

test("v2 server commands compress generation prompts with supplied focus and delivery", async (t) => {
    const sessionID = `ses_server_commands_compress_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID,
        contextMessages: toV2History(h.history),
        commandSurface: true,
    })
    const files = [
        {
            uri: "file:///focus.md",
            name: "focus.md",
            source: { type: "uri", uri: "file:///focus.md" },
        },
    ]
    const agents = [{ name: "reviewer" }]
    const skills = [{ id: "skill_review" }]

    await v2Harness.runCommand("compress inspect parser boundary", {
        delivery: "queue",
        files,
        agents,
        skills,
    })

    assert.equal(v2Harness.prompt.mock.callCount(), 1)
    const call = v2Harness.prompt.mock.calls[0]?.arguments[0] as any
    assert.equal(call.sessionID, sessionID)
    assert.match(call.text, /Call enter_housekeeping/)
    assert.match(call.text, /Additional user focus:\ninspect parser boundary/)
    assert.equal(call.delivery, "queue")
    assert.deepEqual(call.files, files)
    assert.deepEqual(call.agents, agents)
    assert.deepEqual(call.skills, skills)
    assert.equal(v2Harness.synthetic.mock.callCount(), 0)
})

test("v2 server commands rewrite generation prompts with supplied block aspect and delivery", async (t) => {
    const sessionID = `ses_server_commands_rewrite_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = await seedVersionedSummaryFixture(h)
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID,
        contextMessages,
        commandSurface: true,
    })

    await v2Harness.runCommand("rewrite 1 tighten examples", { delivery: "steer" })

    assert.equal(v2Harness.prompt.mock.callCount(), 1)
    const call = v2Harness.prompt.mock.calls[0]?.arguments[0] as any
    assert.equal(call.sessionID, sessionID)
    assert.match(call.text, /Rewrite the summary for compression block #1\./)
    assert.match(call.text, /instruction: "tighten examples"/)
    assert.equal(call.delivery, "steer")
    assert.equal(v2Harness.synthetic.mock.callCount(), 0)
})

for (const command of ["compress", "rewrite"] as const) {
    for (const manualModeEnabled of [true, false]) {
        test(`v2 ${command} authorization restores manual=${manualModeEnabled} after its generated pass and next user turn`, async (t) => {
            const sessionID = `ses_manual_lifecycle_${randomUUID()}`
            const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
            const contextMessages =
                command === "rewrite"
                    ? await seedVersionedSummaryFixture(h)
                    : toV2History(h.history)
            const v2Harness = await createV2Harness(t, {
                root: h.root,
                sessionID,
                contextMessages,
                commandSurface: true,
                compressMode: "range",
                manualModeEnabled,
            })
            const project = () =>
                v2Harness.projectContext({
                    messages: v2RequestFromHistory(h.history),
                    options: {},
                })
            await project()
            await v2Harness.runCommand(command === "rewrite" ? "rewrite 1" : "compress")
            const admissionCall = v2Harness.prompt.mock.calls[0]!
            const admitted = await admissionCall.result
            const submitted = admissionCall.arguments[0] as any
            h.addText(admitted.id, submitted.text, "user")
            const generated = h.history.at(-1)!
            v2Harness.setContext([...v2Harness.getContext(), ...toV2History([generated])])
            await project()
            await project()

            const enter = { messageID: "msg_manual_enter", callID: "call_manual_enter" }
            v2Harness.appendToolCall(
                enter.messageID,
                enter.callID,
                "enter_housekeeping",
                {},
                {
                    status: "running",
                },
            )
            await v2Harness.execute("enter_housekeeping", {}, enter)
            if (command === "compress") {
                const args = {
                    topic: "Parser",
                    content: [{ startId: "m0001", endId: "m0002", summary: "Parser findings" }],
                }
                const identity = {
                    messageID: "msg_manual_compress",
                    callID: "call_manual_compress",
                }
                v2Harness.appendToolCall(identity.messageID, identity.callID, "compress", args, {
                    status: "running",
                })
                await v2Harness.execute("compress", args, identity)
            } else {
                await v2Harness.execute("rewrite_summary", {
                    blockId: 1,
                    summary: "Rewritten parser findings",
                })
            }
            const leave = { messageID: "msg_manual_leave", callID: "call_manual_leave" }
            const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
            v2Harness.appendToolCall(
                leave.messageID,
                leave.callID,
                "leave_housekeeping",
                { force: true },
                {
                    text: receipt,
                    metadata: { title: "Housekeeping receipt" },
                },
            )

            h.addText("msg_manual_next_user", "Continue normal work.", "user")
            const nextUser = h.history.at(-1)!
            v2Harness.setContext([...v2Harness.getContext(), ...toV2History([nextUser])])
            await project()
            const nextEnter = {
                messageID: "msg_manual_next_enter",
                callID: "call_manual_next_enter",
            }
            v2Harness.appendToolCall(
                nextEnter.messageID,
                nextEnter.callID,
                "enter_housekeeping",
                {},
                {
                    status: "running",
                },
            )
            await v2Harness.execute("enter_housekeeping", {}, nextEnter)
            const args = {
                topic: "Later work",
                content: [{ startId: "m0003", endId: "m0004", summary: "Later findings" }],
            }
            const identity = {
                messageID: "msg_manual_next_compress",
                callID: "call_manual_next_compress",
            }
            v2Harness.appendToolCall(identity.messageID, identity.callID, "compress", args, {
                status: "running",
            })
            if (manualModeEnabled)
                await assert.rejects(
                    v2Harness.execute("compress", args, identity),
                    /Manual mode: compress blocked/,
                )
            else await v2Harness.execute("compress", args, identity)
        })
    }
}

test("v2 queued compression expires for intervening ordinary users and authorizes its own later turn", async (t) => {
    const sessionID = `ses_manual_queued_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID,
        contextMessages: toV2History(h.history),
        commandSurface: true,
        compressMode: "range",
        manualModeEnabled: true,
    })
    const project = () =>
        v2Harness.projectContext({
            messages: v2RequestFromHistory(h.history),
            options: {},
        })
    await project()
    await v2Harness.runCommand("compress", { delivery: "queue" })
    const admissionCall = v2Harness.prompt.mock.calls[0]!
    const admitted = await admissionCall.result
    const submitted = admissionCall.arguments[0] as any
    h.addText("msg_manual_queued_ordinary", "Work before the queued command.", "user")
    v2Harness.setContext([...v2Harness.getContext(), ...toV2History([h.history.at(-1)!])])
    await project()
    const enter = { messageID: "msg_queued_enter", callID: "call_queued_enter" }
    v2Harness.appendToolCall(
        enter.messageID,
        enter.callID,
        "enter_housekeeping",
        {},
        {
            status: "running",
        },
    )
    await v2Harness.execute("enter_housekeeping", {}, enter)
    const args = {
        topic: "Parser",
        content: [{ startId: "m0001", endId: "m0002", summary: "Queued parser findings" }],
    }
    await assert.rejects(v2Harness.execute("compress", args), /Manual mode: compress blocked/)

    h.addText(admitted.id, submitted.text, "user")
    v2Harness.setContext([...v2Harness.getContext(), ...toV2History([h.history.at(-1)!])])
    await project()
    await project()
    const identity = { messageID: "msg_queued_compress", callID: "call_queued_compress" }
    v2Harness.appendToolCall(identity.messageID, identity.callID, "compress", args, {
        status: "running",
    })
    await v2Harness.execute("compress", args, identity)
})

for (const mutation of [
    "editor",
    "memo-set",
    "memo-clear",
    "memo-blank",
    "toggle-cull",
    "toggle-original",
    "toggle-rewrite",
    "protect",
    "unprotect",
] as const) {
    test(`v2 server commands persist ${mutation} across setup restart`, async (t) => {
        const sessionID = `ses_server_persist_${randomUUID()}`
        const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
        const contextMessages = await seedVersionedSummaryFixture(h, {
            committedRewrites: ["Existing rewrite"],
        })
        const options = { root: h.root, sessionID, contextMessages, commandSurface: true }
        const v2Harness = await createV2Harness(t, options)
        const memoFile = join(h.root, "memo.md")
        const summaryFile = join(h.root, "summary.md")
        await writeFile(memoFile, "Saved memo from editor")
        await writeFile(summaryFile, "Saved summary from editor")
        if (mutation === "unprotect") await v2Harness.runCommand("protect m0003")
        if (mutation === "toggle-rewrite") await v2Harness.runCommand("toggle 1 1")
        // Persist a known baseline independently of the command under test.
        await v2Harness.runCommand(`memo-file ${memoFile}`)
        const commands = {
            editor: `edit-file 1 ${summaryFile}`,
            "memo-set": "memo set Saved manual memo",
            "memo-clear": "memo clear",
            "memo-blank": "memo set",
            "toggle-cull": "toggle 1 0",
            "toggle-original": "toggle 1 1",
            "toggle-rewrite": "toggle 1 2",
            protect: "protect m0003",
            unprotect: "unprotect m0003",
        }
        await v2Harness.runCommand(commands[mutation])

        const persisted = JSON.parse(await readFile(getSessionFilePath(sessionID), "utf8"))
        const expectedMemo =
            mutation === "memo-clear" || mutation === "memo-blank"
                ? ""
                : mutation === "memo-set"
                  ? "Saved manual memo"
                  : "Saved memo from editor"
        assert.deepEqual(persisted.memo, expectedMemo ? [expectedMemo] : null)
        const expectedVersion =
            mutation === "toggle-cull"
                ? 0
                : mutation === "toggle-original"
                  ? 1
                  : mutation === "editor"
                    ? 3
                    : 2
        assert.equal((await persistedBlock(sessionID)).activeVersionIndex, expectedVersion)
        assert.deepEqual(persisted.protectedRefs, mutation === "protect" ? ["m0003"] : [])
        if (mutation === "editor")
            assert.ok(
                (await persistedBlock(sessionID)).summaryVersions.includes(
                    "Saved summary from editor",
                ),
            )

        const restarted = await createV2Harness(t, options)
        assert.equal((await restarted.readMemo()).content, expectedMemo || "(memo is empty)")
        await restarted.runCommand("toggle 1")
        assert.match(
            (restarted.synthetic.mock.calls.at(-1)?.arguments[0] as any).text,
            new RegExp(`Active: ${expectedVersion === 0 ? "disabled" : `v${expectedVersion}`}\\b`),
        )
        await restarted.runCommand("protect")
        const protectedListing = (restarted.synthetic.mock.calls.at(-1)?.arguments[0] as any).text
        if (mutation === "protect") assert.match(protectedListing, /m0003/)
        else assert.match(protectedListing, /No messages are manually protected/)
        assert.equal(v2Harness.prompt.mock.callCount(), 0)
    })
}

test("v2 server commands exclude owned display-only synthetic while keeping ordinary synthetic", async (t) => {
    const sessionID = `ses_server_commands_display_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const contextMessages = toV2History(h.history)
    contextMessages.push({
        id: "msg_owned_context_output",
        type: "synthetic",
        text: "DCP Statistics: owned output",
        metadata: { hyperdcp: { displayOnly: true } },
        time: { created: 20 },
    })
    contextMessages.push({
        id: "msg_ordinary_synthetic_output",
        type: "synthetic",
        text: "Ordinary synthetic report",
        metadata: { source: "goal" },
        time: { created: 21 },
    })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID,
        contextMessages,
        commandSurface: true,
    })

    const request = {
        sessionID,
        options: {},
        messages: [
            {
                id: "msg_source_1",
                role: "user",
                content: [{ type: "text", text: "Investigate the parser boundary." }],
            },
            {
                id: "msg_owned_request_output",
                role: "user",
                metadata: { hyperdcp: { displayOnly: true } },
                content: [{ type: "text", text: "DCP Statistics: owned output" }],
            },
            {
                id: "msg_owned_context_output",
                role: "user",
                content: [{ type: "text", text: "DCP Statistics: owned output" }],
            },
            {
                id: "msg_ordinary_synthetic_output",
                role: "user",
                content: [{ type: "text", text: "Ordinary synthetic report" }],
            },
        ],
    }
    await v2Harness.projectContext(request)

    const ids = request.messages.map((message) => message.id)
    assert.equal(ids.includes("msg_owned_request_output"), false)
    assert.equal(ids.includes("msg_owned_context_output"), false)
    assert.equal(ids.includes("msg_ordinary_synthetic_output"), true)
    assert.doesNotMatch(JSON.stringify(request.messages), /owned output/)
    assert.match(JSON.stringify(request.messages), /Ordinary synthetic report/)
})

test("v2 server commands generation admission failure propagates without synthetic output", async (t) => {
    const sessionID = `ses_server_commands_error_${randomUUID()}`
    const h = await createHousekeepingHarness(t, { messages: v2FixtureMessages(sessionID) })
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID,
        contextMessages: toV2History(h.history),
        commandSurface: true,
        manualModeEnabled: true,
        compressMode: "range",
    })
    await v2Harness.projectContext({
        messages: v2RequestFromHistory(h.history),
        options: {},
    })
    v2Harness.prompt.mock.mockImplementation(async () => {
        throw new Error("generation admission denied")
    })

    await assert.rejects(v2Harness.runCommand("compress"), /generation admission denied/)

    assert.equal(v2Harness.synthetic.mock.callCount(), 0)
    assert.deepEqual(v2Harness.getContext(), toV2History(h.history))
    h.addText("msg_after_failed_admission", "Continue normal work.", "user")
    v2Harness.setContext(toV2History(h.history))
    await v2Harness.projectContext({
        messages: v2RequestFromHistory(h.history),
        options: {},
    })
    const enter = { messageID: "msg_failed_admission_enter", callID: "call_failed_admission_enter" }
    v2Harness.appendToolCall(
        enter.messageID,
        enter.callID,
        "enter_housekeeping",
        {},
        {
            status: "running",
        },
    )
    await v2Harness.execute("enter_housekeeping", {}, enter)
    await assert.rejects(
        v2Harness.execute("compress", {
            topic: "Parser",
            content: [{ startId: "m0001", endId: "m0002", summary: "Untriggered parser findings" }],
        }),
        /Manual mode: compress blocked/,
    )
})

async function runV2NotificationLifecycle(
    t: TestContext,
    options: Omit<V2HarnessOptions, "root" | "sessionID" | "contextMessages"> & {
        configureV2?: (v2Harness: any) => void
    } = {},
) {
    const sessionID = `ses_native_notification_${randomUUID()}`
    const h = await createHousekeepingHarness(t, {
        messages: v2FixtureMessages(sessionID),
        mode: "range",
    })
    const { configureV2, ...v2Options } = options
    const v2Harness = await createV2Harness(t, {
        root: h.root,
        sessionID,
        contextMessages: toV2History(h.history),
        commandSurface: true,
        compressMode: "range",
        ...v2Options,
    })
    configureV2?.(v2Harness)
    const suffix = nextV2FixtureSuffix()
    const enter = {
        messageID: `msg_notify_enter_${suffix}`,
        callID: `call_notify_enter_${suffix}`,
    }
    v2Harness.appendToolCall(
        enter.messageID,
        enter.callID,
        "enter_housekeeping",
        {},
        { status: "running" },
    )
    await v2Harness.execute("enter_housekeeping", {}, enter)
    const input = {
        topic: "Parser",
        content: [{ startId: "m0001", endId: "m0002", summary: "Parser findings." }],
    }
    const compress = {
        messageID: `msg_notify_compress_${suffix}`,
        callID: `call_notify_compress_${suffix}`,
    }
    v2Harness.appendToolCall(compress.messageID, compress.callID, "compress", input, {
        status: "running",
    })
    await v2Harness.execute("compress", input, compress)
    const leave = {
        messageID: `msg_notify_leave_${suffix}`,
        callID: `call_notify_leave_${suffix}`,
    }
    const receipt = await v2Harness.execute("leave_housekeeping", { force: true }, leave)
    v2Harness.appendToolCall(
        leave.messageID,
        leave.callID,
        "leave_housekeeping",
        { force: true },
        { text: receipt, created: 30 },
    )
    return { h, v2Harness, receipt, sessionID }
}

test("v2 compression notifications stay silent when notifications are off", async (t) => {
    const { h, v2Harness } = await runV2NotificationLifecycle(t, {
        pruneNotification: "off",
        pruneNotificationType: "chat",
        showCompression: true,
    })

    assert.equal(v2Harness.synthetic.mock.callCount(), 0)
    assert.equal(v2Harness.toastEvents.length, 0)
    const committed = await persistedBlockById(h.sessionID)
    assert.equal(committed?.endId, "m0002")
    assert.ok(committed?.effectiveMessageIds.includes("msg_source_1"))
})

test("v2 compression messages deliver owned display-only synthetic and keep the committed block", async (t) => {
    const { h, v2Harness, sessionID } = await runV2NotificationLifecycle(t, {
        pruneNotification: "detailed",
        pruneNotificationType: "chat",
        showCompression: true,
    })

    assert.equal(v2Harness.synthetic.mock.callCount(), 1)
    const call = v2Harness.synthetic.mock.calls[0]?.arguments[0] as any
    assert.equal(call.sessionID, sessionID)
    assert.equal(call.resume, false)
    assert.equal(call.metadata?.hyperdcp?.displayOnly, true)
    assert.match(call.text, /▣ DCP \|/)
    assert.match(call.text, /Compression #1/)
    assert.match(call.text, /Topic: Parser/)
    assert.match(call.text, /Items: 2 messages/)
    assert.match(call.text, /Compression \(~/)
    assert.equal(v2Harness.toastEvents.length, 0)
    const committed = await persistedBlockById(h.sessionID)
    assert.equal(committed?.endId, "m0002")
    assert.ok(committed?.effectiveMessageIds.includes("msg_source_1"))
})

test("v2 compression toasts emit through the registered notification RPC", async (t) => {
    const { h, v2Harness, sessionID } = await runV2NotificationLifecycle(t, {
        pruneNotification: "detailed",
        pruneNotificationType: "toast",
        showCompression: true,
        configureV2(v2Harness) {
            Object.assign(v2Harness.host.location, { workspaceID: "ws_notification" })
        },
    })

    assert.equal(v2Harness.rpcRegister.mock.callCount(), 1)
    const registration = v2Harness.rpcRegistrations[0]
    assert.equal(registration?.definition?.id, "hyperdcp-notifications")
    assert.deepEqual(registration?.definition?.methods, {})
    assert.equal(registration?.definition?.events?.toast?.schema?.type, "object")
    assert.deepEqual(registration?.handlers, {})
    assert.equal(v2Harness.toastEvents.length, 1)
    const payload = v2Harness.toastEvents[0] as any
    assert.equal(payload.sessionID, sessionID)
    assert.equal(payload.workspaceID, "ws_notification")
    assert.equal(payload.title, "DCP: Compress Notification")
    assert.equal(payload.variant, "info")
    assert.equal(payload.duration, 5000)
    assert.match(payload.message, /▣ DCP \|/)
    assert.match(payload.message, /Compression #1/)
    assert.match(payload.message, /Topic: Parser/)
    assert.match(payload.message, /Items: 2 messages/)
    assert.match(payload.message, /Compression \(~/)
    assert.equal(v2Harness.synthetic.mock.callCount(), 0)
    const committed = await persistedBlockById(h.sessionID)
    assert.equal(committed?.endId, "m0002")
})

test("v2 compression notification delivery failure leaves the commit intact", async (t) => {
    const { h, v2Harness, receipt } = await runV2NotificationLifecycle(t, {
        pruneNotification: "detailed",
        pruneNotificationType: "chat",
        showCompression: true,
        configureV2(v2Harness) {
            v2Harness.synthetic.mock.mockImplementation(async () => {
                throw new Error("notification delivery unavailable")
            })
        },
    })

    assert.match(receipt, /Housekeeping complete/)
    assert.equal(v2Harness.synthetic.mock.callCount(), 1)
    const committed = await persistedBlockById(h.sessionID)
    assert.equal(committed?.endId, "m0002")
    assert.ok(committed?.effectiveMessageIds.includes("msg_source_1"))
})
