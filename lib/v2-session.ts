import { fileURLToPath } from "node:url"
import type { Plugin } from "@opencode/plugin"
import type { SkillContext, WithParts } from "./state"

export type V2SessionInfo = Awaited<ReturnType<Plugin.Context["session"]["get"]>>
export type V2PermissionRule = NonNullable<V2SessionInfo["permissions"]>[number]
export type V2SessionMessage = Awaited<ReturnType<Plugin.Context["session"]["context"]>>[number]
type V2UserMessage = Extract<V2SessionMessage, { type: "user" }>
type V2AssistantMessage = Extract<V2SessionMessage, { type: "assistant" }>
type V2CompactionMessage = Extract<V2SessionMessage, { type: "compaction" }>
export type V2FileAttachment = NonNullable<V2UserMessage["files"]>[number]
export type V2AssistantContent = V2AssistantMessage["content"][number]
export type V2ToolState = Extract<V2AssistantContent, { type: "tool" }>["state"]

export function isOwnedDisplayOnlyMetadata(metadata: Record<string, unknown> | undefined): boolean {
    if (!metadata) return false
    const hyperdcp = metadata.hyperdcp
    return (
        typeof hyperdcp === "object" &&
        hyperdcp !== null &&
        (hyperdcp as Record<string, unknown>).displayOnly === true
    )
}

export function isOwnedDisplayOnlyMessage(message: V2SessionMessage): boolean {
    return message.type === "synthetic" && isOwnedDisplayOnlyMetadata(message.metadata)
}

type AssistantInfo = Extract<WithParts["info"], { role: "assistant" }>
type UserInfo = Extract<WithParts["info"], { role: "user" }>
type CorePart = WithParts["parts"][number]
type CoreToolPart = Extract<CorePart, { type: "tool" }>
type CoreToolState = CoreToolPart["state"]

function preparedUserSkills(message: V2UserMessage) {
    const seen = new Set<string>()
    return (message.skills ?? []).flatMap((skill) => {
        if (
            typeof skill.id !== "string" ||
            !skill.id ||
            typeof skill.name !== "string" ||
            !skill.name ||
            typeof skill.text !== "string" ||
            !skill.text.trim() ||
            seen.has(skill.id)
        )
            return []
        seen.add(skill.id)
        return [{ id: skill.id, name: skill.name, text: skill.text }]
    })
}

export function preparedSkillAttachments(messages: readonly V2SessionMessage[]): SkillContext[] {
    return messages.flatMap((message) =>
        message.type !== "user"
            ? []
            : preparedUserSkills(message).map((skill) => ({
                  name: skill.name,
                  callId: `hyperdcp:attachment:${JSON.stringify([message.id, skill.id])}`,
                  input: { id: skill.id },
                  title: skill.name,
                  output: skill.text,
                  metadata: { name: skill.name },
              })),
    )
}

function partId(messageID: string, index: number): string {
    return `${messageID}:part:${index}`
}

function userInfo(
    message: V2UserMessage | Extract<V2SessionMessage, { type: "synthetic" }>,
    sessionID: string,
): UserInfo {
    return {
        id: message.id,
        sessionID,
        role: "user",
        time: { created: message.time?.created ?? 0 },
        agent: "user",
        model: {
            providerID: "",
            modelID: "",
        },
    }
}

function assistantInfo(
    message: V2AssistantMessage | V2CompactionMessage,
    sessionID: string,
    created: number,
): AssistantInfo {
    return {
        id: message.id,
        sessionID,
        role: "assistant",
        time: {
            created,
            ...("completed" in message.time && message.time.completed !== undefined
                ? { completed: message.time.completed }
                : {}),
        },
        parentID: "",
        modelID: message.type === "assistant" ? (message.model?.id ?? "") : "",
        providerID: message.type === "assistant" ? (message.model?.providerID ?? "") : "",
        mode: "",
        agent: message.type === "assistant" ? (message.agent ?? "assistant") : "assistant",
        path: { cwd: "", root: "" },
        cost: 0,
        tokens:
            message.type === "assistant" && message.tokens
                ? {
                      ...message.tokens,
                      cache: { ...message.tokens.cache },
                  }
                : {
                      input: 0,
                      output: 0,
                      reasoning: 0,
                      cache: { read: 0, write: 0 },
                  },
    }
}

function errorText(error: unknown): string {
    if (typeof error === "string") return error
    if (!error || typeof error !== "object") return String(error)
    const record = error as Record<string, unknown>
    if (typeof record.message === "string") return record.message
    const data = record.data
    if (
        data &&
        typeof data === "object" &&
        typeof (data as Record<string, unknown>).message === "string"
    )
        return (data as Record<string, string>).message
    return JSON.stringify(error)
}

function toolState(
    state: V2ToolState | undefined,
    start: number,
    end: number | undefined,
): CoreToolState {
    const input =
        state?.input && typeof state.input === "object"
            ? (state.input as Record<string, unknown>)
            : {}
    if (state?.status === "completed") {
        const output = (state.content ?? [])
            .filter((content) => content.type === "text")
            .map((content) => content.text ?? "")
            .join("")
        return {
            status: "completed",
            input,
            output,
            title: typeof state.metadata?.title === "string" ? state.metadata.title : "",
            metadata: state.metadata ?? {},
            time: { start, end: end ?? start },
        }
    }
    if (state?.status === "error")
        return {
            status: "error",
            input,
            error: errorText(state.error),
            metadata: state.metadata ?? {},
            time: { start, end: end ?? start },
        }
    if (state?.status === "running")
        return {
            status: "running",
            input,
            title: typeof state.metadata?.title === "string" ? state.metadata.title : undefined,
            metadata: state.metadata ?? {},
            time: { start },
        }
    return {
        status: "pending",
        input,
        raw: typeof state?.input === "string" ? state.input : "",
    }
}

function assistantParts(message: V2AssistantMessage, sessionID: string): CorePart[] {
    const created = message.time?.created ?? 0
    return (message.content ?? []).flatMap((content, index): CorePart[] => {
        if (content.type === "text")
            return [
                {
                    id: partId(message.id, index),
                    sessionID,
                    messageID: message.id,
                    type: "text",
                    text: content.text ?? "",
                },
            ]
        if (content.type === "reasoning")
            return [
                {
                    id: partId(message.id, index),
                    sessionID,
                    messageID: message.id,
                    type: "reasoning",
                    text: content.text ?? "",
                    time: {
                        start: content.time?.created ?? created,
                        ...(content.time?.completed !== undefined
                            ? { end: content.time.completed }
                            : {}),
                    },
                },
            ]
        if (content.type === "tool")
            return [
                {
                    id: partId(message.id, index),
                    sessionID,
                    messageID: message.id,
                    type: "tool",
                    callID: content.id,
                    tool: content.name,
                    state: toolState(
                        content.state,
                        content.time?.created ?? created,
                        content.time?.completed ?? content.time?.ran,
                    ),
                    metadata: "metadata" in content.state ? content.state.metadata : undefined,
                },
            ]
        return []
    })
}

function attachmentLocation(file: V2FileAttachment): string | undefined {
    if (file.source.type !== "uri") return undefined
    try {
        const url = new URL(file.source.uri)
        return url.protocol === "file:" ? fileURLToPath(url) : undefined
    } catch (error) {
        if (error instanceof TypeError) return undefined
        throw error
    }
}

const IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"])

function userAttachmentParts(message: V2SessionMessage, sessionID: string): CorePart[] {
    if (message.type !== "user") return []
    const seen = new Map<string, Set<string>>()
    return (message.files ?? []).flatMap((file, index): CorePart[] => {
        if (IMAGE_MIMES.has(file.mime) || file.mime === "application/pdf") {
            if (IMAGE_MIMES.has(file.mime) && file.source.type === "inline" && file.mention?.text) {
                const metadata = JSON.stringify([
                    file.mime,
                    file.name ?? null,
                    file.description ?? null,
                    file.mention.text,
                ])
                const payloads = seen.get(metadata) ?? new Set<string>()
                if (payloads.has(file.data)) return []
                payloads.add(file.data)
                seen.set(metadata, payloads)
            }
            const location = attachmentLocation(file)
            return [
                ...(location === undefined
                    ? []
                    : [
                          {
                              id: `${partId(message.id, index + 1)}:location`,
                              sessionID,
                              messageID: message.id,
                              type: "text" as const,
                              text: `Attached file: ${location}`,
                          },
                      ]),
                {
                    id: partId(message.id, index + 1),
                    sessionID,
                    messageID: message.id,
                    type: "file",
                    mime: file.mime,
                    filename: file.name,
                    url: `data:${file.mime};base64,${file.data}`,
                },
            ]
        }
        const directory = file.mime === "application/x-directory"
        if (file.mime !== "text/plain" && !directory) return []
        const text = `\n\n${[
            directory
                ? `Attached directory: ${attachmentLocation(file) ?? file.name ?? (file.source.type === "uri" ? file.source.uri : "directory")}`
                : `Attached file: ${file.name ?? (file.source.type === "uri" ? file.source.uri : "inline attachment")}`,
            file.description === undefined ? undefined : `Description: ${file.description}`,
            directory && file.data.length === 0 ? undefined : "",
            directory && file.data.length === 0
                ? undefined
                : Buffer.from(file.data, "base64").toString("utf8"),
        ]
            .filter((line): line is string => line !== undefined)
            .join("\n")}`
        return [
            {
                id: partId(message.id, index + 1),
                sessionID,
                messageID: message.id,
                type: "text",
                text,
            },
        ]
    })
}

function preparedSkillParts(message: V2UserMessage, sessionID: string): CorePart[] {
    return preparedUserSkills(message).map((skill) => ({
        id: `${message.id}:skill:${JSON.stringify(skill.id)}`,
        sessionID,
        messageID: message.id,
        type: "text",
        text: skill.text,
    }))
}

export function normalizeV2History(messages: V2SessionMessage[], sessionID: string): WithParts[] {
    return messages.flatMap((message): WithParts[] => {
        const created = message.time?.created ?? 0
        if (message.type === "user" || message.type === "synthetic") {
            const ignored = isOwnedDisplayOnlyMessage(message)
            return [
                {
                    info: userInfo(message, sessionID),
                    parts: [
                        ...(message.type === "user" ? preparedSkillParts(message, sessionID) : []),
                        {
                            id: partId(message.id, 0),
                            sessionID,
                            messageID: message.id,
                            type: "text",
                            text: message.text ?? "",
                            ...(ignored ? { ignored: true } : {}),
                        },
                        ...userAttachmentParts(message, sessionID),
                    ],
                },
            ]
        }
        if (message.type === "assistant")
            return [
                {
                    info: assistantInfo(message, sessionID, created),
                    parts: assistantParts(message, sessionID),
                },
            ]
        if (message.type === "compaction" && message.status === "completed")
            return [
                {
                    info: {
                        ...assistantInfo(message, sessionID, created),
                        summary: true,
                    },
                    parts: [
                        {
                            id: partId(message.id, 0),
                            sessionID,
                            messageID: message.id,
                            type: "text",
                            text: message.summary ?? "",
                        },
                    ],
                },
            ]
        return []
    })
}

const V2_TODO_STATUSES = new Set<unknown>(["pending", "in_progress", "completed", "cancelled"])

function parseV2Todos(value: unknown): Array<{ content: string; status: unknown }> {
    if (!Array.isArray(value)) return []
    return value.flatMap((item) => {
        if (!item || typeof item !== "object") return []
        const record = item as Record<string, unknown>
        if (typeof record.content !== "string" || !record.content) return []
        return [
            {
                content: record.content,
                status: V2_TODO_STATUSES.has(record.status) ? record.status : "pending",
            },
        ]
    })
}

export function v2SessionTodos(
    messages: readonly V2SessionMessage[],
    boundary?: string,
): unknown[] {
    const boundaryIndex = boundary ? messages.findIndex((message) => message.id === boundary) : -1
    const scoped = boundaryIndex === -1 ? messages : messages.slice(0, boundaryIndex)
    let latest: V2ToolState | undefined
    for (const message of scoped) {
        if (message.type !== "assistant") continue
        for (const content of message.content ?? []) {
            if (content.type !== "tool" || content.name !== "todowrite") continue
            if (content.state.status === "completed") latest = content.state
        }
    }
    const input = latest?.input
    const todos =
        input && typeof input === "object" ? (input as Record<string, unknown>).todos : undefined
    return parseV2Todos(todos)
}
