import "./helpers/storage-env"
import assert from "node:assert/strict"
import test from "node:test"
import { renderMemo, type Memo } from "../lib/memo"
import {
    createHousekeepingRepository,
    type HousekeepingEntry,
    type HousekeepingEntryRef,
    type HousekeepingEpisodeRef,
    type HousekeepingRepository,
} from "../lib/housekeeping/repository"
import {
    acceptHousekeepingOperation,
    type HousekeepingAcceptance,
    type HousekeepingWorkspace,
} from "../lib/housekeeping/acceptance"
import { readWorkingMemo, type HousekeepingMemoEdit } from "../lib/housekeeping/staging-memo"
import type {
    HousekeepingAcceptedOperation,
    HousekeepingEdit,
    HousekeepingStaging,
} from "../lib/housekeeping/staging"
import type { CompressionBlock } from "../lib/state/types"

const EPISODE_ID = "episode-acceptance"

function block(
    blockId: number,
    runId: number,
    anchorMessageId: string,
    createdAt = blockId,
): CompressionBlock {
    return {
        blockId,
        runId,
        active: blockId === 2,
        deactivatedByUser: false,
        compressedTokens: 100 + blockId,
        summaryTokens: 20 + blockId,
        durationMs: 5 + blockId,
        mode: "range",
        topic: `Topic ${blockId}`,
        batchTopic: `Batch ${blockId}`,
        startId: `m${blockId}`,
        endId: `m${blockId + 1}`,
        anchorMessageId,
        compressMessageId: `compress-${blockId}`,
        compressCallId: `call-${blockId}`,
        includedBlockIds: [],
        consumedBlockIds: [],
        parentBlockIds: [],
        directMessageIds: [],
        directToolIds: [],
        effectiveMessageIds: [],
        effectiveToolIds: [],
        createdAt,
        summary: `Summary ${blockId}`,
        summaryVersions: [`Summary ${blockId}`],
        activeVersionIndex: 1,
    }
}

function appendMemo(content: string): HousekeepingMemoEdit {
    return { kind: "edit-memo", edits: [{ type: "append", content }] }
}

function operation(
    messageId: string,
    callId: string,
    result: string,
    edits: HousekeepingEdit[],
): HousekeepingAcceptedOperation {
    return { messageId, callId, tool: "housekeeping", input: { messageId }, result, edits }
}

function stagingOf(
    entryEdits: HousekeepingEdit[],
    operations: HousekeepingAcceptedOperation[],
    compressionReport: HousekeepingStaging["compressionReport"] = { entries: [] },
): HousekeepingStaging {
    return { entryEdits, operations, compressionReport }
}

function memoEdits(edits: HousekeepingEdit[]): HousekeepingMemoEdit[] {
    return edits.filter(
        (edit): edit is HousekeepingMemoEdit =>
            edit.kind === "edit-memo" ||
            edit.kind === "replace-memo" ||
            edit.kind === "replace-todo-status",
    )
}

function collectEdits(staging: HousekeepingStaging): HousekeepingEdit[] {
    return [...staging.entryEdits, ...staging.operations.flatMap((entry) => entry.edits)]
}

function renderWorking(memo: Memo | null): string {
    return renderMemo(memo ?? [])
}

async function setup(
    sessionId: string,
    entryEdits: HousekeepingEdit[] = [],
): Promise<{
    repository: HousekeepingRepository
    entry: HousekeepingEntry
    entryRef: HousekeepingEntryRef
    workspace: HousekeepingWorkspace
}> {
    const repository = createHousekeepingRepository()
    const entry: HousekeepingEntry = {
        episodeId: EPISODE_ID,
        memo: ["Committed."],
        blocks: [block(1, 1, "m1")],
    }
    const entryRef = await repository.persistEntry(sessionId, entry)
    const checkpoint = await repository.persistCheckpoint(
        sessionId,
        EPISODE_ID,
        entryRef,
        stagingOf(entryEdits, []),
    )
    const reference: HousekeepingEpisodeRef = { episodeId: EPISODE_ID, entry: entryRef, checkpoint }
    const workspace: HousekeepingWorkspace = {
        reference,
        staging: await repository.readCheckpoint(sessionId, reference),
    }
    return { repository, entry, entryRef, workspace }
}

test("accepts Alpha then Beta, checkpointing before publishing a stable workspace", async () => {
    const sessionId = "session/acceptance-sequence"
    const { repository, entryRef, workspace } = await setup(sessionId)
    const initialReference = structuredClone(workspace.reference)
    const calls: string[] = []
    let liveStableDuringRoot = true
    let publishedCandidate: HousekeepingWorkspace | undefined

    const observingRepository: HousekeepingRepository = {
        ...repository,
        async persistCheckpoint(...args) {
            calls.push("checkpoint")
            return repository.persistCheckpoint(...args)
        },
    }

    async function prepareWorking(
        staging: HousekeepingStaging,
        edit: HousekeepingMemoEdit,
    ): Promise<Memo | null> {
        const baseline = await repository.readEntry(sessionId, EPISODE_ID, entryRef)
        return readWorkingMemo(
            async () => baseline.memo,
            memoEdits([...collectEdits(staging), edit]),
        )
    }

    const dependencies = {
        sessionId,
        workspace,
        repository: observingRepository,
        async persistWorkspace(candidate: HousekeepingWorkspace) {
            calls.push("root")
            publishedCandidate = structuredClone(candidate)
            if (workspace.reference.checkpoint.id !== initialReference.checkpoint.id)
                liveStableDuringRoot = false
            if (workspace.staging.operations.length !== 0) liveStableDuringRoot = false
        },
    }

    let alphaWorking: Memo | null = null
    const alpha = await acceptHousekeepingOperation(
        dependencies,
        { messageId: "m-alpha", callId: "c-alpha", tool: "memo", input: { content: "Alpha" } },
        async (staging) => {
            const edit = appendMemo("Alpha")
            alphaWorking = await prepareWorking(staging, edit)
            return { result: "Alpha result.", edits: [edit] }
        },
    )
    assert.equal(alpha, "Alpha result.")
    assert.equal(renderWorking(alphaWorking), "Committed.\nAlpha")
    assert.deepEqual(calls, ["checkpoint", "root"])
    assert.equal(liveStableDuringRoot, true)
    assert.equal(workspace.staging.operations.length, 1)
    assert.notEqual(workspace.reference.checkpoint.id, initialReference.checkpoint.id)
    assert.deepEqual(publishedCandidate?.reference, workspace.reference)

    let betaWorking: Memo | null = null
    const beta = await acceptHousekeepingOperation(
        dependencies,
        { messageId: "m-beta", callId: "c-beta", tool: "memo", input: { content: "Beta" } },
        async (staging) => {
            const edit = appendMemo("Beta")
            betaWorking = await prepareWorking(staging, edit)
            return { result: "Beta result.", edits: [edit] }
        },
    )
    assert.equal(beta, "Beta result.")
    assert.equal(renderWorking(betaWorking), "Committed.\nAlpha\nBeta")
    assert.deepEqual(calls, ["checkpoint", "root", "checkpoint", "root"])

    const restored = await repository.readCheckpoint(sessionId, workspace.reference)
    const baseline = await repository.readEntry(sessionId, EPISODE_ID, workspace.reference.entry)
    const restoredMemo = await readWorkingMemo(
        async () => baseline.memo,
        memoEdits(collectEdits(restored)),
    )
    assert.equal(renderWorking(restoredMemo), "Committed.\nAlpha\nBeta")
    assert.equal(restored.operations.length, 2)
    assert.equal(
        await repository.readSavedOperationResult(
            sessionId,
            workspace.reference,
            "m-alpha",
            "c-alpha",
        ),
        "Alpha result.",
    )
    assert.equal(
        await repository.readSavedOperationResult(
            sessionId,
            workspace.reference,
            "m-beta",
            "c-beta",
        ),
        "Beta result.",
    )
})

test("edit duplication guard returns saved tool results without preparing or persisting again", async () => {
    const sessionId = "session/acceptance-retry"
    const { repository, entryRef, workspace } = await setup(sessionId)
    const operationA = operation("m-a", "c-a", "A result.", [appendMemo("Alpha")])
    const operationEmpty = operation("m-empty", "c-empty", "", [appendMemo("Empty")])
    const savedStaging = stagingOf([], [operationA, operationEmpty])
    const savedCheckpoint = await repository.persistCheckpoint(
        sessionId,
        EPISODE_ID,
        entryRef,
        savedStaging,
    )
    const savedReference: HousekeepingEpisodeRef = {
        episodeId: EPISODE_ID,
        entry: entryRef,
        checkpoint: savedCheckpoint,
    }
    const restarted: HousekeepingWorkspace = {
        reference: savedReference,
        staging: await repository.readCheckpoint(sessionId, savedReference),
    }
    void workspace

    let prepareCalls = 0
    let checkpointCalls = 0
    let rootCalls = 0
    const observedRepository: HousekeepingRepository = {
        ...repository,
        async persistCheckpoint(...args) {
            checkpointCalls += 1
            return repository.persistCheckpoint(...args)
        },
    }
    const dependencies = {
        sessionId,
        workspace: restarted,
        repository: observedRepository,
        async persistWorkspace() {
            rootCalls += 1
        },
    }
    const prepare = async (): Promise<HousekeepingAcceptance> => {
        prepareCalls += 1
        return { result: "A result.", edits: [appendMemo("Alpha")] }
    }

    const retryA = await acceptHousekeepingOperation(
        dependencies,
        { messageId: "m-a", callId: "c-a", tool: "memo", input: { content: "Different" } },
        prepare,
    )
    assert.equal(retryA, "A result.")
    assert.equal(prepareCalls, 0)
    assert.equal(checkpointCalls, 0)
    assert.equal(rootCalls, 0)

    const retryEmpty = await acceptHousekeepingOperation(
        dependencies,
        { messageId: "m-empty", callId: "c-empty", tool: "memo", input: {} },
        prepare,
    )
    assert.equal(retryEmpty, "")
    assert.equal(prepareCalls, 0)

    const otherMessage = await acceptHousekeepingOperation(
        dependencies,
        { messageId: "m-other", callId: "c-a", tool: "memo", input: { content: "Alpha" } },
        prepare,
    )
    assert.equal(otherMessage, "A result.")
    assert.equal(prepareCalls, 1)
    assert.equal(checkpointCalls, 1)
    assert.equal(rootCalls, 1)
    assert.equal(restarted.staging.operations.length, 3)
    assert.deepEqual(restarted.staging.operations[2]!.edits, operationA.edits)
    assert.equal(restarted.staging.operations[2]!.messageId, "m-other")
})

test("prepare failure cannot publish staging and saved-result read errors propagate", async () => {
    const sessionId = "session/acceptance-prepare-failure"
    const { repository, workspace } = await setup(sessionId)
    const initialReference = structuredClone(workspace.reference)
    const initialStaging = structuredClone(workspace.staging)
    let checkpointCalls = 0
    let rootCalls = 0

    const dependencies = {
        sessionId,
        workspace,
        repository: {
            ...repository,
            async persistCheckpoint(...args) {
                checkpointCalls += 1
                return repository.persistCheckpoint(...args)
            },
        },
        async persistWorkspace() {
            rootCalls += 1
        },
    }

    await assert.rejects(
        acceptHousekeepingOperation(
            dependencies,
            { messageId: "m-x", callId: "c-x", tool: "memo", input: {} },
            async (staging) => {
                staging.operations.push(operation("m-x", "c-x", "Leaked.", [appendMemo("Leaked")]))
                throw new Error("prepare rejected")
            },
        ),
        /prepare rejected/,
    )
    assert.equal(checkpointCalls, 0)
    assert.equal(rootCalls, 0)
    assert.deepEqual(workspace.reference, initialReference)
    assert.deepEqual(workspace.staging, initialStaging)

    let prepareCalls = 0
    const savedResultFailure = {
        sessionId,
        workspace,
        repository: {
            ...repository,
            async readSavedOperationResult(): Promise<string | undefined> {
                throw new Error("saved result read failed")
            },
        },
        async persistWorkspace() {
            rootCalls += 1
        },
    }
    await assert.rejects(
        acceptHousekeepingOperation(
            savedResultFailure,
            { messageId: "m-y", callId: "c-y", tool: "memo", input: {} },
            async () => {
                prepareCalls += 1
                return { result: "Unused.", edits: [] }
            },
        ),
        /saved result read failed/,
    )
    assert.equal(prepareCalls, 0)
})

test("checkpoint and root publication failures preserve the prior state and retry", async () => {
    const sessionId = "session/acceptance-checkpoint-failure"
    const { repository, entryRef, workspace } = await setup(sessionId)
    const initialReference = structuredClone(workspace.reference)
    const initialStaging = structuredClone(workspace.staging)
    let failCheckpoint = true
    let checkpointAttempts = 0
    let rootCalls = 0

    const checkpointDependencies = {
        sessionId,
        workspace,
        repository: {
            ...repository,
            async persistCheckpoint(...args) {
                checkpointAttempts += 1
                if (failCheckpoint) throw new Error("checkpoint failed")
                return repository.persistCheckpoint(...args)
            },
        },
        async persistWorkspace() {
            rootCalls += 1
        },
    }
    const checkpointPrepare = async (): Promise<HousekeepingAcceptance> => ({
        result: "checkpoint retry",
        edits: [appendMemo("Checkpoint")],
    })

    await assert.rejects(
        acceptHousekeepingOperation(
            checkpointDependencies,
            { messageId: "m-cp", callId: "c-cp", tool: "memo", input: {} },
            checkpointPrepare,
        ),
        /checkpoint failed/,
    )
    assert.ok(checkpointAttempts > 0)
    assert.equal(rootCalls, 0)
    assert.deepEqual(workspace.reference, initialReference)
    assert.deepEqual(workspace.staging, initialStaging)
    const preservedMemo = await readWorkingMemo(
        async () => (await repository.readEntry(sessionId, EPISODE_ID, entryRef)).memo,
        memoEdits(collectEdits(workspace.staging)),
    )
    assert.equal(renderWorking(preservedMemo), "Committed.")

    failCheckpoint = false
    const checkpointRetried = await acceptHousekeepingOperation(
        checkpointDependencies,
        { messageId: "m-cp", callId: "c-cp", tool: "memo", input: {} },
        checkpointPrepare,
    )
    assert.equal(checkpointRetried, "checkpoint retry")
    assert.notEqual(workspace.reference.checkpoint.id, initialReference.checkpoint.id)
    assert.equal(workspace.staging.operations.length, 1)
    assert.equal(
        await repository.readSavedOperationResult(sessionId, workspace.reference, "m-cp", "c-cp"),
        "checkpoint retry",
    )

    const rootSession = "session/acceptance-root-failure"
    const rootSetup = await setup(rootSession)
    const rootInitialReference = structuredClone(rootSetup.workspace.reference)
    const rootInitialStaging = structuredClone(rootSetup.workspace.staging)
    let failRoot = true
    let prepareCalls = 0
    let rootAttempts = 0
    const rootDependencies = {
        sessionId: rootSession,
        workspace: rootSetup.workspace,
        repository: rootSetup.repository,
        async persistWorkspace() {
            rootAttempts += 1
            if (failRoot) throw new Error("root failed")
        },
    }
    const rootPrepare = async (): Promise<HousekeepingAcceptance> => {
        prepareCalls += 1
        return { result: "root retry", edits: [appendMemo("Root")] }
    }

    await assert.rejects(
        acceptHousekeepingOperation(
            rootDependencies,
            { messageId: "m-root", callId: "c-root", tool: "memo", input: {} },
            rootPrepare,
        ),
        /root failed/,
    )
    assert.equal(prepareCalls, 1)
    assert.equal(rootAttempts, 1)
    assert.deepEqual(rootSetup.workspace.reference, rootInitialReference)
    assert.deepEqual(rootSetup.workspace.staging, rootInitialStaging)
    const rootPreservedMemo = await readWorkingMemo(
        async () =>
            (
                await rootSetup.repository.readEntry(
                    rootSession,
                    EPISODE_ID,
                    rootSetup.workspace.reference.entry,
                )
            ).memo,
        memoEdits(collectEdits(rootSetup.workspace.staging)),
    )
    assert.equal(renderWorking(rootPreservedMemo), "Committed.")

    failRoot = false
    const rootRetried = await acceptHousekeepingOperation(
        rootDependencies,
        { messageId: "m-root", callId: "c-root", tool: "memo", input: {} },
        rootPrepare,
    )
    assert.equal(rootRetried, "root retry")
    assert.equal(prepareCalls, 2)
    assert.equal(rootAttempts, 2)
    assert.equal(rootSetup.workspace.staging.operations.length, 1)
    assert.equal(
        await rootSetup.repository.readSavedOperationResult(
            rootSession,
            rootSetup.workspace.reference,
            "m-root",
            "c-root",
        ),
        "root retry",
    )
})

test("accumulates block reports and owns accepted inputs, edits, reports and candidates", async () => {
    const sessionId = "session/acceptance-report"
    const todoEdit: HousekeepingEdit = {
        kind: "replace-todo-status",
        todos: [{ content: "Inspect", status: "pending" }],
    }
    const { repository, workspace } = await setup(sessionId, [todoEdit])
    const blockA = block(10, 10, "m10", 1010)
    const blockB = block(11, 11, "m11", 1111)
    const reportA = { blockId: 10, runId: 10, summary: "Resolved A", summaryTokens: 30 }
    const reportB = { blockId: 11, runId: 11, summary: "Resolved B", summaryTokens: 40 }
    const acceptances: HousekeepingAcceptance[] = []
    const inputs: unknown[] = []
    const candidates: HousekeepingWorkspace[] = []

    const dependencies = {
        sessionId,
        workspace,
        repository,
        async persistWorkspace(candidate: HousekeepingWorkspace) {
            candidates.push(candidate)
        },
    }

    async function accept(
        messageId: string,
        callId: string,
        input: unknown,
        acceptance: HousekeepingAcceptance,
    ): Promise<string> {
        inputs.push(input)
        acceptances.push(acceptance)
        return acceptHousekeepingOperation(
            dependencies,
            { messageId, callId, tool: "compress", input },
            async () => acceptance,
        )
    }

    const first = await accept(
        "m-block-a",
        "c-block-a",
        { block: blockA },
        {
            result: "A",
            edits: [
                {
                    kind: "create-block",
                    block: blockA,
                    selectedMessages: [],
                    inheritedMessageIds: [],
                    pruneTokens: 0,
                },
            ],
            compressionReport: { entries: [reportA], topic: "First" },
        },
    )
    assert.equal(first, "A")
    const second = await accept(
        "m-block-b",
        "c-block-b",
        { block: blockB },
        {
            result: "B",
            edits: [
                {
                    kind: "create-block",
                    block: blockB,
                    selectedMessages: [],
                    inheritedMessageIds: [],
                    pruneTokens: 0,
                },
            ],
            compressionReport: { entries: [reportB], topic: "Second" },
        },
    )
    assert.equal(second, "B")

    assert.equal(workspace.staging.operations.length, 2)
    assert.deepEqual(workspace.staging.entryEdits, [todoEdit])
    assert.deepEqual(workspace.staging.compressionReport.entries, [reportA, reportB])
    assert.equal(workspace.staging.compressionReport.topic, "Second")
    assert.deepEqual(workspace.staging.operations[0]!.edits, [
        {
            kind: "create-block",
            block: blockA,
            selectedMessages: [],
            inheritedMessageIds: [],
            pruneTokens: 0,
        },
    ])
    assert.deepEqual(workspace.staging.operations[1]!.edits, [
        {
            kind: "create-block",
            block: blockB,
            selectedMessages: [],
            inheritedMessageIds: [],
            pruneTokens: 0,
        },
    ])
    const created = workspace.staging.operations[0]!.edits[0]
    assert.equal(created?.kind, "create-block")
    if (created?.kind === "create-block") {
        assert.equal(created.block.blockId, 10)
        assert.equal(created.block.runId, 10)
        assert.equal(created.block.createdAt, 1010)
    }
    const todoEdits = collectEdits(workspace.staging).filter(
        (edit) => edit.kind === "replace-todo-status",
    )
    assert.equal(todoEdits.length, 1)

    const stored = structuredClone(workspace.staging)
    ;(inputs[0] as { block: CompressionBlock }).block.summary = "Mutated input"
    const acceptanceBlock = acceptances[0]!.edits[0]
    if (acceptanceBlock?.kind === "create-block") acceptanceBlock.block.summary = "Mutated edit"
    acceptances[0]!.compressionReport!.entries[0]!.summary = "Mutated report"
    for (const candidate of candidates) {
        candidate.staging.operations[0]!.edits.length = 0
        candidate.staging.compressionReport.entries.length = 0
    }

    assert.deepEqual(workspace.staging, stored)
    const restored = await repository.readCheckpoint(sessionId, workspace.reference)
    assert.deepEqual(restored, stored)
})
