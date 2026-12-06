import type { PluginConfig } from "../config"
import type { Logger } from "../logger"
import type { PromptStore } from "../prompts/store"
import type { SessionState, WithParts } from "../state"
import type { HousekeepingRepository } from "./repository"

export interface ToolExecutionContext {
    sessionID: string
    messageID: string
    callID?: string
}

export interface SharedOperationContext {
    state: SessionState
    logger: Logger
    config: PluginConfig
    prompts: PromptStore
    refreshSession(sessionID: string): Promise<WithParts[]>
    housekeepingRepository?: HousekeepingRepository
}

export interface GuardOperationContext {
    state: SessionState
    config: PluginConfig
    refreshSession(sessionID: string): Promise<WithParts[]>
}

export function operationIdentity(messageID: string, callID: string): string {
    return `${messageID}\0${callID}`
}

export const LEAVE_QUALIFYING_OPERATIONS = new Set([
    "compress",
    "rewrite_summary",
    "expand_block",
    "toggle_summary_version",
    "command:decompress",
    "command:toggle",
])
