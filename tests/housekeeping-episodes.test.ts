import "./helpers/storage-env"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import test from "node:test"
import { applyHousekeepingStaging } from "../lib/housekeeping/application"
import type { HousekeepingWorkspace } from "../lib/housekeeping/acceptance"
import {
    housekeepingHistoryEntry,
    reconcileHousekeepingEpisodes,
    type HousekeepingEpisode,
} from "../lib/housekeeping/episodes"
import {
    HOUSEKEEPING_ENTRY_WITHOUT_COMPRESSION,
    projectHousekeepingHistory,
} from "../lib/housekeeping/history"
import {
    createHousekeepingRepository,
    type HousekeepingCheckpointRef,
    type HousekeepingEntry,
    type HousekeepingEpisodeRef,
    type HousekeepingRepository,
} from "../lib/housekeeping/repository"
import type {
    HousekeepingAcceptedOperation,
    HousekeepingEdit,
    HousekeepingStaging,
} from "../lib/housekeeping/staging"
import { readWorkingMemo, type HousekeepingMemoEdit } from "../lib/housekeeping/staging-memo"
import { createSessionState, type WithParts } from "../lib/state"
import type { Memo } from "../lib/memo"
import { ordinaryMessage } from "./helpers/housekeeping"

function appendMemo(content: string): HousekeepingEdit {
    return { kind: "edit-memo", edits: [{ type: "append", content }] }
}

function operation(
    messageId: string,
    callId: string,
    tool: string,
    result: string,
    edits: HousekeepingEdit[],
): HousekeepingAcceptedOperation {
    return { messageId, callId, tool, input: {}, result, edits }
}

function stagingOf(
    operations: HousekeepingAcceptedOperation[],
    entryEdits: HousekeepingEdit[] = [],
): HousekeepingStaging {
    return { entryEdits, operations, compressionReport: { entries: [] } }
}

function memoEditsOf(staging: HousekeepingStaging): HousekeepingMemoEdit[] {
    return [...staging.entryEdits, ...staging.operations.flatMap((item) => item.edits)].filter(
        (edit): edit is HousekeepingMemoEdit =>
            edit.kind === "edit-memo" ||
            edit.kind === "replace-memo" ||
            edit.kind === "replace-todo-status",
    )
}

function toolCallMessage(sessionID: string, id: string, callID: string, tool: string): WithParts {
    const message = ordinaryMessage(sessionID, id, "assistant", "")
    message.parts = [
        {
            id: `${id}-${callID}-tool`,
            messageID: id,
            sessionID,
            type: "tool",
            tool,
            callID,
            state: {
                status: "completed",
                input: {},
                output: "",
                title: tool,
                metadata: {},
                time: { start: 1, end: 2 },
            },
        },
    ]
    return message
}

async function persistEntryFixture(
    repository: HousekeepingRepository,
    sessionId: string,
    episodeId: string,
    memo: Memo,
): Promise<{
    entry: HousekeepingEntry
    entryRef: HousekeepingEpisodeRef["entry"]
    entryCheckpoint: HousekeepingCheckpointRef
}> {
    const entry: HousekeepingEntry = { episodeId, memo: structuredClone(memo), blocks: [] }
    const entryRef = await repository.persistEntry(sessionId, entry)
    const entryCheckpoint = await repository.persistCheckpoint(
        sessionId,
        episodeId,
        entryRef,
        stagingOf([]),
    )
    return { entry, entryRef, entryCheckpoint }
}

interface CompletedInitial {
    memo: Memo
    totalPruneTokens: number
    pruneTokenCounter: number
    baseRevision: number
}

async function persistCompletedEpisode(
    repository: HousekeepingRepository,
    sessionId: string,
    episodeId: string,
    operations: HousekeepingAcceptedOperation[],
    initial: CompletedInitial,
): Promise<{
    entry: HousekeepingEntry
    entryRef: HousekeepingEpisodeRef["entry"]
    entryCheckpoint: HousekeepingCheckpointRef
    checkpoints: HousekeepingCheckpointRef[]
    reference: HousekeepingEpisodeRef
    staging: HousekeepingStaging
    episode: HousekeepingEpisode
}> {
    const { entry, entryRef, entryCheckpoint } = await persistEntryFixture(
        repository,
        sessionId,
        episodeId,
        initial.memo,
    )
    const checkpoints: HousekeepingCheckpointRef[] = []
    let staging = stagingOf([])
    for (const item of operations) {
        staging = stagingOf([...staging.operations, item])
        checkpoints.push(
            await repository.persistCheckpoint(sessionId, episodeId, entryRef, staging),
        )
    }
    const reference: HousekeepingEpisodeRef = {
        episodeId,
        entry: entryRef,
        checkpoint: checkpoints.at(-1)!,
    }
    const candidate = createSessionState()
    candidate.sessionId = sessionId
    candidate.memo = structuredClone(initial.memo)
    candidate.stats.totalPruneTokens = initial.totalPruneTokens
    candidate.stats.pruneTokenCounter = initial.pruneTokenCounter
    candidate.contentRevision = initial.baseRevision
    const application = await applyHousekeepingStaging(candidate, entry, staging)
    candidate.contentRevision = initial.baseRevision + 1
    const applicationRef = await repository.persistApplication(sessionId, reference, application)
    const episode: HousekeepingEpisode = {
        id: `episode-${episodeId}`,
        sessionId,
        entryMessageId: "entry-message",
        entryCallId: "entry-call",
        entryCreatedAt: 1,
        sourceMessageIds: operations.map((item) => item.messageId),
        baseRevision: initial.baseRevision,
        reference,
        entryCheckpoint,
        operations: operations.map((item, index) => ({
            messageId: item.messageId,
            callId: item.callId,
            tool: item.tool,
            checkpoint: checkpoints[index]!,
        })),
        completed: {
            leaveMessageId: "leave-message",
            leaveCallId: "leave-call",
            receipt: "Committed.",
            commitRevision: initial.baseRevision + 1,
            application: applicationRef,
        },
    }
    return { entry, entryRef, entryCheckpoint, checkpoints, reference, staging, episode }
}

test("active cut selects the surviving command checkpoint and reuses the workspace on repeat", async (t) => {
    const repository = createHousekeepingRepository()
    const sessionId = `episodes-cut-${randomUUID()}`
    const episodeId = `episode-cut-${randomUUID()}`
    const { entry, entryRef, entryCheckpoint } = await persistEntryFixture(
        repository,
        sessionId,
        episodeId,
        ["Committed."],
    )

    const alpha = operation("alpha-message", "alpha-call", "command:memo", "Alpha saved.", [
        appendMemo("Alpha"),
    ])
    const alphaStaging = stagingOf([alpha])
    const alphaCheckpoint = await repository.persistCheckpoint(
        sessionId,
        episodeId,
        entryRef,
        alphaStaging,
    )

    const beta = operation("beta-message", "beta-call", "edit_memo", "Beta saved.", [
        appendMemo("Beta"),
    ])
    const betaStaging = stagingOf([alpha, beta])
    const betaCheckpoint = await repository.persistCheckpoint(
        sessionId,
        episodeId,
        entryRef,
        betaStaging,
    )

    const betaReference: HousekeepingEpisodeRef = {
        episodeId,
        entry: entryRef,
        checkpoint: betaCheckpoint,
    }
    const workspace: HousekeepingWorkspace = { reference: betaReference, staging: betaStaging }
    const history: HousekeepingEpisode[] = [
        {
            id: "episode-active-cut",
            sessionId,
            entryMessageId: "entry-message",
            entryCallId: "entry-call",
            entryCreatedAt: 1,
            sourceMessageIds: ["alpha-message"],
            baseRevision: 4,
            reference: betaReference,
            entryCheckpoint,
            operations: [
                {
                    messageId: "alpha-message",
                    callId: "alpha-call",
                    tool: "command:memo",
                    checkpoint: alphaCheckpoint,
                },
                {
                    messageId: "beta-message",
                    callId: "beta-call",
                    tool: "edit_memo",
                    checkpoint: betaCheckpoint,
                },
            ],
        },
    ]

    const state = createSessionState()
    state.sessionId = sessionId
    state.memo = ["Committed."]
    state.contentRevision = 4

    const messages = [
        toolCallMessage(sessionId, "entry-message", "entry-call", "enter_housekeeping"),
        ordinaryMessage(sessionId, "alpha-message", "user", "Command memo edit."),
    ]

    const beforeState = structuredClone(state)
    const beforeHistory = structuredClone(history)
    const beforeWorkspace = structuredClone(workspace)

    const readCheckpoint = t.mock.fn(repository.readCheckpoint)
    const wrapped: HousekeepingRepository = { ...repository, readCheckpoint }

    const first = await reconcileHousekeepingEpisodes(state, history, workspace, messages, wrapped)
    const alphaReference: HousekeepingEpisodeRef = {
        episodeId,
        entry: entryRef,
        checkpoint: alphaCheckpoint,
    }
    assert.deepEqual(first.workspace?.reference, alphaReference)
    const stagedMemo = await readWorkingMemo(
        async () => entry.memo,
        memoEditsOf(first.workspace!.staging),
    )
    assert.equal((stagedMemo ?? []).join("\n"), "Committed.\nAlpha")
    assert.deepEqual(first.state.memo, ["Committed."])
    assert.deepEqual(state.memo, ["Committed."])
    assert.equal(
        await wrapped.readSavedOperationResult(
            sessionId,
            first.workspace!.reference,
            "alpha-message",
            "alpha-call",
        ),
        "Alpha saved.",
    )
    assert.equal(first.history.length, 1)
    assert.equal(first.history[0]!.operations.length, 1)
    assert.deepEqual(first.history[0]!.operations[0], {
        messageId: "alpha-message",
        callId: "alpha-call",
        tool: "command:memo",
        checkpoint: alphaCheckpoint,
    })

    const checkpointReads = readCheckpoint.mock.callCount()
    const second = await reconcileHousekeepingEpisodes(
        first.state,
        first.history,
        first.workspace,
        messages,
        wrapped,
    )
    assert.equal(readCheckpoint.mock.callCount(), checkpointReads)
    assert.deepEqual(second.workspace?.reference, alphaReference)

    const entryRemoved = await reconcileHousekeepingEpisodes(
        state,
        history,
        workspace,
        [messages[1]!],
        wrapped,
    )
    assert.equal(entryRemoved.workspace, null)
    assert.equal(entryRemoved.history[0]!.reverted, true)

    assert.deepEqual(state, beforeState)
    assert.deepEqual(history, beforeHistory)
    assert.deepEqual(workspace, beforeWorkspace)
})

test("episode facts project completed housekeeping without reading saved edit details", async () => {
    const repository = createHousekeepingRepository()
    const sessionId = `episodes-projection-${randomUUID()}`
    const { episode } = await persistCompletedEpisode(
        repository,
        sessionId,
        `episode-projection-${randomUUID()}`,
        [
            operation("alpha-message", "alpha-call", "edit_memo", "Alpha saved.", [
                appendMemo("Alpha"),
            ]),
        ],
        { memo: ["Committed."], totalPruneTokens: 0, pruneTokenCounter: 0, baseRevision: 0 },
    )
    const messages = [
        toolCallMessage(sessionId, "entry-message", "entry-call", "enter_housekeeping"),
        toolCallMessage(sessionId, "alpha-message", "alpha-call", "edit_memo"),
        toolCallMessage(sessionId, "leave-message", "leave-call", "leave_housekeeping"),
    ]
    const before = structuredClone({ episode, messages })
    const projected = projectHousekeepingHistory(messages, [housekeepingHistoryEntry(episode)])
    assert.deepEqual(
        projected.map((message) => message.info.id),
        ["entry-message", "leave-message"],
    )
    const entryPart = projected[0]!.parts[0]!
    const leavePart = projected[1]!.parts[0]!
    assert.equal(
        entryPart.type === "tool" &&
            entryPart.state.status === "completed" &&
            entryPart.state.output,
        `1 memo edit. ${HOUSEKEEPING_ENTRY_WITHOUT_COMPRESSION}`,
    )
    assert.equal(
        leavePart.type === "tool" &&
            leavePart.state.status === "completed" &&
            leavePart.state.output,
        episode.completed!.receipt,
    )
    const active = structuredClone(episode)
    delete active.completed
    assert.deepEqual(
        projectHousekeepingHistory(messages, [housekeepingHistoryEntry(active)]),
        messages,
    )
    assert.deepEqual({ episode, messages }, before)
})

test("completed episode undoes, reopens and redoes without repeating detail reads", async (t) => {
    const repository = createHousekeepingRepository()
    const sessionId = `episodes-undo-${randomUUID()}`
    const episodeId = `episode-undo-${randomUUID()}`
    const alpha = operation("alpha-message", "alpha-call", "edit_memo", "Alpha saved.", [
        appendMemo("Alpha"),
        { kind: "change-compression-savings", tokens: 12 },
    ])
    const { reference, episode } = await persistCompletedEpisode(
        repository,
        sessionId,
        episodeId,
        [alpha],
        {
            memo: ["Committed."],
            totalPruneTokens: 20,
            pruneTokenCounter: 7,
            baseRevision: 4,
        },
    )

    const messages = [
        toolCallMessage(sessionId, "entry-message", "entry-call", "enter_housekeeping"),
        toolCallMessage(sessionId, "alpha-message", "alpha-call", "edit_memo"),
    ]
    const state = createSessionState()
    state.sessionId = sessionId
    state.memo = ["Committed.", "Alpha"]
    state.stats.totalPruneTokens = 32
    state.stats.pruneTokenCounter = 7
    state.contentRevision = 5
    const history = [structuredClone(episode)]

    const beforeState = structuredClone(state)
    const beforeHistory = structuredClone(history)

    const readApplication = t.mock.fn(repository.readApplication)
    const readCheckpoint = t.mock.fn(repository.readCheckpoint)
    const wrapped: HousekeepingRepository = { ...repository, readApplication, readCheckpoint }

    const first = await reconcileHousekeepingEpisodes(state, history, null, messages, wrapped)
    assert.deepEqual(first.state.memo, ["Committed."])
    assert.equal(first.state.stats.totalPruneTokens, 20)
    assert.equal(first.state.stats.pruneTokenCounter, 7)
    assert.equal(first.state.contentRevision, 4)
    assert.equal(first.history[0]!.reverted, true)
    assert.deepEqual(first.workspace?.reference, reference)
    assert.equal(first.changed, true)
    assert.equal(readApplication.mock.callCount(), 1)

    const reopenedCheckpoints = readCheckpoint.mock.callCount()
    const second = await reconcileHousekeepingEpisodes(
        first.state,
        first.history,
        first.workspace,
        messages,
        wrapped,
    )
    assert.equal(readApplication.mock.callCount(), 1)
    assert.equal(readCheckpoint.mock.callCount(), reopenedCheckpoints)
    assert.deepEqual(second.state.memo, ["Committed."])
    assert.equal(second.history[0]!.reverted, true)

    const withLeave = [
        ...messages,
        toolCallMessage(sessionId, "leave-message", "leave-call", "leave_housekeeping"),
    ]
    const third = await reconcileHousekeepingEpisodes(
        second.state,
        second.history,
        second.workspace,
        withLeave,
        wrapped,
    )
    assert.deepEqual(third.state.memo, ["Committed.", "Alpha"])
    assert.equal(third.state.stats.totalPruneTokens, 32)
    assert.equal(third.state.stats.pruneTokenCounter, 7)
    assert.equal(third.state.contentRevision, 5)
    assert.equal(third.workspace, null)
    assert.equal(third.history[0]!.reverted, false)
    assert.equal(third.changed, true)
    assert.equal(readApplication.mock.callCount(), 2)

    const fourth = await reconcileHousekeepingEpisodes(
        third.state,
        third.history,
        third.workspace,
        withLeave,
        wrapped,
    )
    assert.equal(readApplication.mock.callCount(), 2)
    assert.equal(fourth.changed, false)

    assert.deepEqual(state, beforeState)
    assert.deepEqual(history, beforeHistory)
})

test("intact and compaction-exempt completed episodes retain a command operation without detail reads", async (t) => {
    const repository = createHousekeepingRepository()
    const sessionId = `episodes-intact-${randomUUID()}`
    const episodeId = `episode-intact-${randomUUID()}`
    const command = operation(
        "command-message",
        "command-call",
        "command:edit-memo",
        "Command saved.",
        [appendMemo("Command memo.")],
    )
    const { episode } = await persistCompletedEpisode(repository, sessionId, episodeId, [command], {
        memo: ["Committed."],
        totalPruneTokens: 20,
        pruneTokenCounter: 7,
        baseRevision: 4,
    })

    const intactMessages = [
        toolCallMessage(sessionId, "entry-message", "entry-call", "enter_housekeeping"),
        toolCallMessage(sessionId, "leave-message", "leave-call", "leave_housekeeping"),
        ordinaryMessage(sessionId, "command-message", "user", "Command memo edit."),
    ]
    const state = createSessionState()
    state.sessionId = sessionId
    state.memo = ["Committed.", "Command memo."]
    state.stats.totalPruneTokens = 20
    state.stats.pruneTokenCounter = 7
    state.contentRevision = 5
    const history = [structuredClone(episode)]

    const readEntry = t.mock.fn(repository.readEntry)
    const readCheckpoint = t.mock.fn(repository.readCheckpoint)
    const readApplication = t.mock.fn(repository.readApplication)
    const wrapped: HousekeepingRepository = {
        ...repository,
        readEntry,
        readCheckpoint,
        readApplication,
    }

    const beforeState = structuredClone(state)
    const beforeHistory = structuredClone(history)
    const intact = await reconcileHousekeepingEpisodes(
        state,
        history,
        null,
        intactMessages,
        wrapped,
    )
    assert.equal(intact.changed, false)
    assert.deepEqual(intact.state, beforeState)
    assert.deepEqual(intact.history, beforeHistory)
    assert.equal(intact.history[0]!.operations.length, 1)
    assert.equal(intact.history[0]!.operations[0]!.messageId, "command-message")
    assert.equal(readEntry.mock.callCount(), 0)
    assert.equal(readCheckpoint.mock.callCount(), 0)
    assert.equal(readApplication.mock.callCount(), 0)

    const compactedMessages = [
        toolCallMessage(sessionId, "leave-message", "leave-call", "leave_housekeeping"),
        ordinaryMessage(sessionId, "command-message", "user", "Command memo edit."),
    ]
    const compacted = createSessionState()
    compacted.sessionId = sessionId
    compacted.memo = ["Committed.", "Command memo."]
    compacted.stats.totalPruneTokens = 20
    compacted.stats.pruneTokenCounter = 7
    compacted.contentRevision = 5
    compacted.lastCompaction = 100
    const beforeCompacted = structuredClone(compacted)
    const compactedHistory = structuredClone(history)

    const exempt = await reconcileHousekeepingEpisodes(
        compacted,
        compactedHistory,
        null,
        compactedMessages,
        wrapped,
    )
    assert.equal(exempt.changed, false)
    assert.deepEqual(exempt.state, beforeCompacted)
    assert.deepEqual(exempt.history, compactedHistory)
    assert.equal(readEntry.mock.callCount(), 0)
    assert.equal(readCheckpoint.mock.callCount(), 0)
    assert.equal(readApplication.mock.callCount(), 0)
})

test("read failures reject without changing inputs and a retry applies one undo", async (t) => {
    const repository = createHousekeepingRepository()
    const sessionId = `episodes-failure-${randomUUID()}`
    const episodeId = `episode-failure-${randomUUID()}`
    const alpha = operation("alpha-message", "alpha-call", "edit_memo", "Alpha saved.", [
        appendMemo("Alpha"),
        { kind: "change-compression-savings", tokens: 12 },
    ])
    const { entry, reference, episode } = await persistCompletedEpisode(
        repository,
        sessionId,
        episodeId,
        [alpha],
        {
            memo: ["Committed."],
            totalPruneTokens: 20,
            pruneTokenCounter: 7,
            baseRevision: 4,
        },
    )

    const messages = [
        toolCallMessage(sessionId, "entry-message", "entry-call", "enter_housekeeping"),
        toolCallMessage(sessionId, "alpha-message", "alpha-call", "edit_memo"),
    ]
    const state = createSessionState()
    state.sessionId = sessionId
    state.memo = ["Committed.", "Alpha"]
    state.stats.totalPruneTokens = 32
    state.stats.pruneTokenCounter = 7
    state.contentRevision = 5
    const history = [structuredClone(episode)]

    const beforeState = structuredClone(state)
    const beforeHistory = structuredClone(history)

    let applicationFailure: Error | null = new Error("Application detail unavailable.")
    let checkpointFailure: Error | null = null
    const readApplication = t.mock.fn(
        async (...args: Parameters<HousekeepingRepository["readApplication"]>) => {
            if (applicationFailure) throw applicationFailure
            return repository.readApplication(...args)
        },
    )
    const readCheckpoint = t.mock.fn(
        async (...args: Parameters<HousekeepingRepository["readCheckpoint"]>) => {
            if (checkpointFailure) throw checkpointFailure
            return repository.readCheckpoint(...args)
        },
    )
    const wrapped: HousekeepingRepository = { ...repository, readApplication, readCheckpoint }

    const applicationError = applicationFailure
    await assert.rejects(
        reconcileHousekeepingEpisodes(state, history, null, messages, wrapped),
        (error) => error === applicationError,
    )
    assert.equal(readApplication.mock.callCount(), 1)
    assert.equal(readCheckpoint.mock.callCount(), 0)
    assert.deepEqual(state, beforeState)
    assert.deepEqual(history, beforeHistory)

    applicationFailure = null
    const checkpointError = new Error("Checkpoint unavailable.")
    checkpointFailure = checkpointError
    await assert.rejects(
        reconcileHousekeepingEpisodes(state, history, null, messages, wrapped),
        (error) => error === checkpointError,
    )
    assert.equal(readApplication.mock.callCount(), 2)
    assert.equal(readCheckpoint.mock.callCount(), 1)
    assert.deepEqual(state, beforeState)
    assert.deepEqual(history, beforeHistory)

    checkpointFailure = null
    const recovered = await reconcileHousekeepingEpisodes(state, history, null, messages, wrapped)
    assert.equal(readApplication.mock.callCount(), 3)
    assert.equal(readCheckpoint.mock.callCount(), 2)
    assert.equal(recovered.state.stats.totalPruneTokens, 20)
    assert.equal(recovered.state.stats.pruneTokenCounter, 7)
    assert.deepEqual(recovered.state.memo, ["Committed."])
    assert.equal(recovered.state.contentRevision, 4)
    assert.equal(recovered.history[0]!.reverted, true)
    assert.deepEqual(recovered.workspace?.reference, reference)
    const stagedMemo = await readWorkingMemo(
        async () => entry.memo,
        memoEditsOf(recovered.workspace!.staging),
    )
    assert.equal((stagedMemo ?? []).join("\n"), "Committed.\nAlpha")

    assert.deepEqual(state, beforeState)
    assert.deepEqual(history, beforeHistory)
})
