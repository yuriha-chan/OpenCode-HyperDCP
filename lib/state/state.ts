import type { SessionState, SkillContext, ToolParameterEntry, WithParts } from "./types"
import type { Logger } from "../logger"
import { applyPendingCompressionDurations } from "../compress/timing"
import type { HousekeepingWorkspace } from "../housekeeping/acceptance"
import type { HousekeepingEpisode } from "../housekeeping/episodes"
import {
    decodeSubagentExecutions,
    loadSessionState,
    saveSessionState,
    saveSessionStateStrict,
    restoreHousekeepingEpisodes,
    restoreHousekeepingWorkspace,
    HousekeepingMetadataError,
} from "./persistence"
import { convertV101Housekeeping } from "./v101-housekeeping"
import { decodeSkillContexts } from "./housekeeping-draft-codec"
import type { SubagentExecution } from "../subagents/protection"
import {
    isSubAgentSession,
    findLastCompactionTimestamp,
    countTurns,
    resetOnCompaction,
    createPruneMessagesState,
    loadPruneMessagesState,
    loadPruneMap,
    collectTurnNudgeAnchors,
} from "./utils"
import { getLastUserMessage } from "../messages/query"

export const checkSession = async (
    client: any,
    state: SessionState,
    logger: Logger,
    messages: WithParts[],
    manualModeDefault: boolean,
): Promise<void> => {
    const lastUserMessage = getLastUserMessage(messages)
    const lastSessionId = lastUserMessage?.info.sessionID ?? messages.at(-1)?.info.sessionID
    if (!lastSessionId) return

    if (state.sessionId === null || state.sessionId !== lastSessionId) {
        logger.info(`Session changed: ${state.sessionId} -> ${lastSessionId}`)
        try {
            await ensureSessionInitialized(
                client,
                state,
                lastSessionId,
                logger,
                messages,
                manualModeDefault,
            )
        } catch (err: any) {
            logger.error("Failed to initialize session state", { error: err.message })
            if (err instanceof HousekeepingMetadataError) throw err
        }
    }

    const lastCompactionTimestamp = findLastCompactionTimestamp(messages)
    if (lastCompactionTimestamp > state.lastCompaction) {
        state.lastCompaction = lastCompactionTimestamp
        resetOnCompaction(state)
        logger.info("Detected compaction - reset stale state", {
            timestamp: lastCompactionTimestamp,
        })

        saveSessionState(state, logger).catch((error) => {
            logger.warn("Failed to persist state reset after compaction", {
                error: error instanceof Error ? error.message : String(error),
            })
        })
    }

    state.currentTurn = countTurns(state, messages)
}

export function createSessionState(): SessionState {
    return {
        sessionId: null,
        isSubAgent: false,
        manualMode: false,
        preCompressManualMode: false,
        compressPermission: undefined,
        pendingManualTrigger: null,
        prune: {
            tools: new Map<string, number>(),
            messages: createPruneMessagesState(),
        },
        nudges: {
            contextLimitAnchors: new Set<string>(),
            turnNudgeAnchors: new Set<string>(),
            iterationNudgeAnchors: new Set<string>(),
        },
        stats: {
            pruneTokenCounter: 0,
            totalPruneTokens: 0,
        },
        compressionTiming: {
            startsByCallId: new Map<string, number>(),
            pendingByCallId: new Map(),
        },
        toolParameters: new Map<string, ToolParameterEntry>(),
        subAgentResultCache: new Map<string, string>(),
        toolIdList: [],
        messageIds: {
            byRawId: new Map<string, string>(),
            byRef: new Map<string, string>(),
            nextRef: 1,
        },
        lastCompaction: 0,
        currentTurn: 0,
        modelContextLimit: undefined,
        systemPromptTokens: undefined,
        protectedRefs: new Set<string>(),
        loadedSkills: [],
        observedSkillAttachments: [],
        protectedSkills: [],
        subagentExecutions: [],
        memo: null,
        debug: {
            enabled: false,
            directory: null,
        },
        autotoggle: false,
        housekeeping: null,
        housekeepingHistory: [],
        revision: 0,
        contentRevision: 0,
    }
}

export function resetSessionState(state: SessionState): void {
    state.sessionId = null
    state.isSubAgent = false
    state.manualMode = false
    state.preCompressManualMode = false
    state.compressPermission = undefined
    state.pendingManualTrigger = null
    state.prune = {
        tools: new Map<string, number>(),
        messages: createPruneMessagesState(),
    }
    state.nudges = {
        contextLimitAnchors: new Set<string>(),
        turnNudgeAnchors: new Set<string>(),
        iterationNudgeAnchors: new Set<string>(),
    }
    state.stats = {
        pruneTokenCounter: 0,
        totalPruneTokens: 0,
    }
    state.toolParameters.clear()
    state.subAgentResultCache.clear()
    state.toolIdList = []
    state.messageIds = {
        byRawId: new Map<string, string>(),
        byRef: new Map<string, string>(),
        nextRef: 1,
    }
    state.lastCompaction = 0
    state.currentTurn = 0
    state.modelContextLimit = undefined
    state.systemPromptTokens = undefined
    state.protectedRefs = new Set<string>()
    state.loadedSkills = []
    state.observedSkillAttachments = []
    state.protectedSkills = []
    state.subagentExecutions = []
    state.memo = null
    state.autotoggle = false
    state.housekeeping = null
    state.housekeepingHistory = []
    state.revision = 0
    state.contentRevision = 0
}

export async function ensureSessionInitialized(
    client: any,
    state: SessionState,
    sessionId: string,
    logger: Logger,
    messages: WithParts[],
    manualModeEnabled: boolean,
): Promise<void> {
    await initializeSessionState(
        () => isSubAgentSession(client, sessionId),
        state,
        sessionId,
        logger,
        messages,
        manualModeEnabled,
    )
}

export async function initializeSessionState(
    resolveSubAgent: () => Promise<boolean>,
    state: SessionState,
    sessionId: string,
    logger: Logger,
    messages: WithParts[],
    manualModeEnabled: boolean,
): Promise<void> {
    if (state.sessionId === sessionId) {
        return
    }

    // logger.info("session ID = " + sessionId)
    // logger.info("Initializing session state", { sessionId: sessionId })

    const persisted = await loadSessionState(sessionId, logger)
    let loadedSkills: SkillContext[]
    let protectedSkills: SkillContext[]
    let observedSkillAttachments: string[]
    try {
        loadedSkills = decodeSkillContexts(persisted?.loadedSkills, "persisted loadedSkills")
        protectedSkills = decodeSkillContexts(
            persisted?.protectedSkills,
            "persisted protectedSkills",
        )
        const observed = persisted?.observedSkillAttachments
        if (
            observed !== undefined &&
            (!Array.isArray(observed) || !observed.every((id) => typeof id === "string"))
        )
            throw new Error("persisted observedSkillAttachments is not a string array.")
        observedSkillAttachments = observed ? [...observed] : []
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new HousekeepingMetadataError(`Invalid persisted skill state: ${detail}`)
    }
    let subagentExecutions: SubagentExecution[]
    try {
        subagentExecutions = decodeSubagentExecutions(
            persisted?.subagentExecutions,
            "persisted subagentExecutions",
        )
    } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        throw new HousekeepingMetadataError(`Invalid persisted subagent executions: ${detail}`)
    }
    const conversion = await convertV101Housekeeping(
        sessionId,
        persisted?.housekeepingHistory,
        persisted?.housekeeping,
    )
    let housekeepingHistory: HousekeepingEpisode[]
    let housekeeping: HousekeepingWorkspace | null
    if (conversion) {
        housekeepingHistory = conversion.history
        housekeeping = conversion.workspace
    } else {
        housekeepingHistory = restoreHousekeepingEpisodes(persisted?.housekeepingHistory)
        housekeeping = await restoreHousekeepingWorkspace(persisted?.housekeeping, sessionId)
    }

    resetSessionState(state)
    state.loadedSkills = loadedSkills
    state.observedSkillAttachments = observedSkillAttachments
    state.protectedSkills = protectedSkills
    state.subagentExecutions = subagentExecutions
    state.manualMode = manualModeEnabled ? "active" : false
    state.sessionId = sessionId

    const isSubAgent = await resolveSubAgent()
    state.isSubAgent = isSubAgent
    // logger.info("isSubAgent = " + isSubAgent)

    state.lastCompaction = findLastCompactionTimestamp(messages)
    state.currentTurn = countTurns(state, messages)
    state.nudges.turnNudgeAnchors = collectTurnNudgeAnchors(messages)

    if (persisted === null) {
        return
    }

    state.prune.tools = loadPruneMap(persisted.prune.tools)
    state.prune.messages = loadPruneMessagesState(persisted.prune.messages)
    state.nudges.contextLimitAnchors = new Set<string>(persisted.nudges.contextLimitAnchors || [])
    state.nudges.turnNudgeAnchors = new Set<string>([
        ...state.nudges.turnNudgeAnchors,
        ...(persisted.nudges.turnNudgeAnchors || []),
    ])
    state.nudges.iterationNudgeAnchors = new Set<string>(
        persisted.nudges.iterationNudgeAnchors || [],
    )
    state.stats = {
        pruneTokenCounter: persisted.stats?.pruneTokenCounter || 0,
        totalPruneTokens: persisted.stats?.totalPruneTokens || 0,
    }
    state.protectedRefs = new Set(persisted.protectedRefs || [])
    state.memo = persisted.memo ?? null
    state.autotoggle = persisted.autotoggle === true
    state.revision = persisted.revision ?? 0
    state.contentRevision = persisted.contentRevision ?? 0
    state.housekeeping = housekeeping
    state.housekeepingHistory = housekeepingHistory

    if (persisted.messageIds) {
        state.messageIds.byRawId = new Map(Object.entries(persisted.messageIds.byRawId))
        state.messageIds.nextRef = persisted.messageIds.nextRef
        state.messageIds.byRef = new Map<string, string>(
            Array.from(state.messageIds.byRawId.entries()).map(([rawId, ref]) => [ref, rawId]),
        )
    }

    if (conversion) await saveSessionStateStrict(state, logger)

    const applied = applyPendingCompressionDurations(state)
    if (applied > 0) {
        await saveSessionState(state, logger)
    }
}
