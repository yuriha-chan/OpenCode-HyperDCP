import "./helpers/storage-env"
import assert from "node:assert/strict"
import { randomUUID } from "node:crypto"
import fsPromises, { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import test from "node:test"
import { gzipSync } from "node:zlib"
import { STORAGE_DIR } from "../lib/paths"
import { readWorkingMemo, type HousekeepingMemoEdit } from "../lib/housekeeping/staging-memo"
import {
    applyHousekeepingStaging,
    restoreHousekeepingApplication,
    type HousekeepingApplication,
} from "../lib/housekeeping/application"
import {
    createHousekeepingRepository,
    type HousekeepingApplicationRef,
    type HousekeepingCheckpointRef,
    type HousekeepingEntry,
    type HousekeepingEntryRef,
    type HousekeepingEpisodeRef,
} from "../lib/housekeeping/repository"
import type {
    HousekeepingAcceptedOperation,
    HousekeepingEdit,
    HousekeepingStaging,
} from "../lib/housekeeping/staging"
import type { CompressionBlock, SkillContext } from "../lib/state/types"
import { createSessionState } from "../lib/state/state"
import { persistHousekeepingCommit } from "../lib/housekeeping/commit"
import { loadSessionState, saveSessionStateStrict } from "../lib/state/persistence"
import { Logger } from "../lib/logger"
import { applyCompressionCreation } from "../lib/compress/state"
import type { CompressionCreation } from "../lib/compress/types"

const EPISODE_ID = "episode-repository"
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

test("commit persistence saves application details before the candidate session without publishing live data", async (t) => {
    const repository = createHousekeepingRepository()
    const sessionId = `commit-${randomUUID()}`
    const { entry, episode } = await persistValidEpisode(repository, sessionId)
    const staging = stagingOf(
        [],
        [operation("memo-message", "memo-call", "Added.", [appendMemo("Alpha")])],
    )
    episode.checkpoint = await repository.persistCheckpoint(
        sessionId,
        episode.episodeId,
        episode.entry,
        staging,
    )
    const workspace = { reference: episode, staging }
    const state = createSessionState()
    state.sessionId = sessionId
    state.memo = structuredClone(entry.memo)
    state.contentRevision = 4
    state.revision = 7
    const before = structuredClone(state)
    const beforeWorkspace = structuredClone(workspace)
    const persistSession = t.mock.fn(async (candidate, application) => {
        assert.deepEqual(state, before)
        assert.deepEqual(workspace, beforeWorkspace)
        assert.deepEqual(candidate.memo, ["Committed.", "Alpha"])
        assert.equal(candidate.contentRevision, 5)
        const detail = await repository.readApplication(sessionId, episode, application)
        assert.deepEqual(detail.memo, { before: ["Committed."], after: ["Committed.", "Alpha"] })
        await saveSessionStateStrict(candidate, new Logger(false))
    })
    const saved = await persistHousekeepingCommit({
        state,
        sessionId,
        workspace,
        baseRevision: 4,
        repository,
        persistSession,
    })
    assert.equal(persistSession.mock.callCount(), 1)
    assert.equal(saved.candidate.revision, 8)
    assert.equal(saved.candidate.contentRevision, 5)
    const persisted = await loadSessionState(sessionId, new Logger(false))
    assert.deepEqual(persisted?.memo, ["Committed.", "Alpha"])
    assert.equal(persisted?.contentRevision, 5)
    assert.deepEqual(state, before)
    assert.deepEqual(workspace, beforeWorkspace)
    const detail = await repository.readApplication(sessionId, episode, saved.application)
    restoreHousekeepingApplication(saved.candidate, detail, "undo")
    assert.deepEqual(saved.candidate.memo, ["Committed."])
    restoreHousekeepingApplication(saved.candidate, detail, "redo")
    assert.deepEqual(saved.candidate.memo, ["Committed.", "Alpha"])
})

test("commit persistence rejects stale revisions and failed dependencies without accepting a commit", async (t) => {
    const repository = createHousekeepingRepository()
    const sessionId = `commit-failure-${randomUUID()}`
    const { entry, episode } = await persistValidEpisode(repository, sessionId)
    const staging = stagingOf(
        [],
        [operation("memo-message", "memo-call", "Added.", [appendMemo("Alpha")])],
    )
    episode.checkpoint = await repository.persistCheckpoint(
        sessionId,
        episode.episodeId,
        episode.entry,
        staging,
    )
    const workspace = { reference: episode, staging }
    const state = createSessionState()
    state.memo = structuredClone(entry.memo)
    state.contentRevision = 4
    const before = structuredClone(state)
    const beforeWorkspace = structuredClone(workspace)
    const readEntry = t.mock.fn(repository.readEntry)
    const persistApplication = t.mock.fn(repository.persistApplication)
    const persistSession = t.mock.fn(async () => {})
    const dependencies = {
        state,
        sessionId,
        workspace,
        baseRevision: 3,
        repository: { ...repository, readEntry, persistApplication },
        persistSession,
    }
    await assert.rejects(
        persistHousekeepingCommit(dependencies),
        /Committed context changed during housekeeping/,
    )
    assert.equal(readEntry.mock.callCount(), 0)
    assert.equal(persistApplication.mock.callCount(), 0)
    assert.equal(persistSession.mock.callCount(), 0)
    dependencies.baseRevision = 4
    const readFailure = new Error("Entry unavailable.")
    readEntry.mock.mockImplementation(async () => {
        throw readFailure
    })
    await assert.rejects(persistHousekeepingCommit(dependencies), (error) => error === readFailure)
    assert.equal(readEntry.mock.callCount(), 1)
    assert.equal(persistApplication.mock.callCount(), 0)
    readEntry.mock.mockImplementation(repository.readEntry)
    const detailFailure = new Error("Application unavailable.")
    persistApplication.mock.mockImplementation(async () => {
        throw detailFailure
    })
    await assert.rejects(
        persistHousekeepingCommit(dependencies),
        (error) => error === detailFailure,
    )
    assert.equal(persistApplication.mock.callCount(), 1)
    assert.equal(persistSession.mock.callCount(), 0)
    persistApplication.mock.mockImplementation(repository.persistApplication)
    const rootFailure = new Error("Session unavailable.")
    persistSession.mock.mockImplementation(async () => {
        throw rootFailure
    })
    await assert.rejects(persistHousekeepingCommit(dependencies), (error) => error === rootFailure)
    assert.equal(persistSession.mock.callCount(), 1)
    assert.deepEqual(state, before)
    assert.deepEqual(workspace, beforeWorkspace)
    persistSession.mock.mockImplementation(async () => {})
    const saved = await persistHousekeepingCommit(dependencies)
    assert.equal(persistSession.mock.callCount(), 2)
    assert.deepEqual(saved.candidate.memo, ["Committed.", "Alpha"])
    assert.deepEqual(state, before)
    assert.deepEqual(workspace, beforeWorkspace)
})

test("command summary records survive checkpoint restoration and apply as independent block changes", async () => {
    const repository = createHousekeepingRepository()
    const sessionId = `command-summary-${randomUUID()}`
    const entry = createEntry()
    const state = createSessionState()
    const original = structuredClone(entry.blocks[0])
    state.prune.messages.blocksById.set(1, structuredClone(original))
    const edits: HousekeepingEdit[] = [
        { kind: "replace-original-summary", blockId: 1, document: "Manual original." },
        { kind: "add-summary-version", blockId: 1, document: "File version." },
        { kind: "select-stored-version", blockId: 1, version: 0 },
    ]
    const staging = stagingOf([], [operation("command-message", "command-call", "Updated.", edits)])
    const entryRef = await repository.persistEntry(sessionId, entry)
    const checkpoint = await repository.persistCheckpoint(
        sessionId,
        entry.episodeId,
        entryRef,
        staging,
    )
    const restored = await repository.readCheckpoint(sessionId, {
        episodeId: entry.episodeId,
        entry: entryRef,
        checkpoint,
    })
    assert.deepEqual(restored.operations[0].edits, edits)
    const application = await applyHousekeepingStaging(state, entry, restored)
    const applied = state.prune.messages.blocksById.get(1)!
    assert.equal(applied.summary, "Manual original.")
    assert.deepEqual(applied.summaryVersions, [...original.summaryVersions, "File version."])
    assert.equal(applied.activeVersionIndex, 0)
    assert.equal(applied.active, original.active)
    restoreHousekeepingApplication(state, application, "undo")
    assert.deepEqual(state.prune.messages.blocksById.get(1), original)
    restoreHousekeepingApplication(state, application, "redo")
    assert.deepEqual(state.prune.messages.blocksById.get(1), applied)
})

test("resolved command activity survives storage and reverses independently of version selection", async () => {
    const repository = createHousekeepingRepository()
    const sessionId = `command-activity-${randomUUID()}`
    const entry = createEntry()
    const original = entry.blocks[0]
    original.active = true
    original.deactivatedByUser = false
    original.deactivatedAt = undefined
    original.deactivatedByBlockId = undefined
    const state = createSessionState()
    state.prune.messages.blocksById.set(original.blockId, structuredClone(original))
    const entryRef = await repository.persistEntry(sessionId, entry)
    const edits: HousekeepingEdit[] = [
        {
            kind: "set-activation",
            blockId: original.blockId,
            active: false,
            deactivatedByUser: true,
            deactivatedAt: 456,
            deactivatedByBlockId: 9,
        },
    ]
    const saveAndRead = async (values: HousekeepingEdit[]) => {
        const checkpoint = await repository.persistCheckpoint(
            sessionId,
            entry.episodeId,
            entryRef,
            stagingOf([], [operation("activity-message", "activity-call", "Updated.", values)]),
        )
        return repository.readCheckpoint(sessionId, {
            episodeId: entry.episodeId,
            entry: entryRef,
            checkpoint,
        })
    }
    const restored = await saveAndRead(edits)
    assert.deepEqual(restored.operations[0].edits, edits)
    const application = await applyHousekeepingStaging(state, entry, restored)
    const deactivated = structuredClone(state.prune.messages.blocksById.get(original.blockId)!)
    assert.equal(deactivated.active, false)
    assert.equal(deactivated.deactivatedByUser, true)
    assert.equal(deactivated.deactivatedAt, 456)
    assert.equal(deactivated.deactivatedByBlockId, 9)
    restoreHousekeepingApplication(state, application, "undo")
    assert.deepEqual(state.prune.messages.blocksById.get(original.blockId), original)
    restoreHousekeepingApplication(state, application, "redo")
    assert.deepEqual(state.prune.messages.blocksById.get(original.blockId), deactivated)

    const reactivated = await saveAndRead([
        ...edits,
        {
            kind: "set-activation",
            blockId: original.blockId,
            active: true,
            deactivatedByUser: false,
        },
        { kind: "select-stored-version", blockId: original.blockId, version: 0 },
    ])
    const reactivation = await applyHousekeepingStaging(state, entry, reactivated)
    const current = state.prune.messages.blocksById.get(original.blockId)!
    assert.equal(current.active, true)
    assert.equal(current.activeVersionIndex, 0)
    assert.equal(current.deactivatedByUser, false)
    assert.equal(current.deactivatedAt, undefined)
    assert.equal(current.deactivatedByBlockId, undefined)
    restoreHousekeepingApplication(state, reactivation, "undo")
    assert.deepEqual(state.prune.messages.blocksById.get(original.blockId), deactivated)
    await assert.rejects(
        saveAndRead([
            {
                ...edits[0],
                deactivatedByUser: "not a boolean",
            } as unknown as HousekeepingEdit,
        ]),
    )
})

test("tool pruning records and conditional removal details survive repository restoration", async () => {
    const repository = createHousekeepingRepository()
    const sessionId = `prune-tools-${randomUUID()}`
    const entry = createEntry()
    const entryRef = await repository.persistEntry(sessionId, entry)
    const edits: HousekeepingEdit[] = [
        { kind: "prune-tools", tools: [{ callId: "tool", tokenCount: 11 }], pruneTokens: 18 },
    ]
    const checkpoint = await repository.persistCheckpoint(
        sessionId,
        entry.episodeId,
        entryRef,
        stagingOf([], [operation("sweep-message", "sweep-call", "Swept.", edits)]),
    )
    const episode = { episodeId: entry.episodeId, entry: entryRef, checkpoint }
    const restored = await repository.readCheckpoint(sessionId, episode)
    assert.deepEqual(restored.operations[0].edits, edits)
    const state = createSessionState()
    state.stats.totalPruneTokens = 20
    state.stats.pruneTokenCounter = 7
    const application = await applyHousekeepingStaging(state, entry, restored)
    const ref = await repository.persistApplication(sessionId, episode, application)
    const saved = await repository.readApplication(sessionId, episode, ref)
    assert.deepEqual(saved.tools, [{ callId: "tool", before: undefined, after: 11 }])
    restoreHousekeepingApplication(state, saved, "undo")
    assert.equal(state.prune.tools.has("tool"), false)
    assert.equal(state.stats.totalPruneTokens, 20)
    assert.equal(state.stats.pruneTokenCounter, 7)
    await assert.rejects(
        repository.persistCheckpoint(
            sessionId,
            entry.episodeId,
            entryRef,
            stagingOf(
                [],
                [
                    operation("bad-message", "bad-call", "Invalid.", [
                        {
                            kind: "prune-tools",
                            tools: [{ callId: "tool", tokenCount: -1 }],
                            pruneTokens: 1,
                        },
                    ]),
                ],
            ),
        ),
    )
})

test("command savings records retain signed values through checkpoint restoration", async () => {
    const repository = createHousekeepingRepository()
    const sessionId = `command-savings-${randomUUID()}`
    const entry = createEntry()
    const entryRef = await repository.persistEntry(sessionId, entry)
    const save = (tokens: number) =>
        repository.persistCheckpoint(
            sessionId,
            entry.episodeId,
            entryRef,
            stagingOf(
                [],
                [
                    operation("savings-message", "savings-call", "Adjusted.", [
                        {
                            kind: "change-compression-savings",
                            tokens,
                        },
                    ]),
                ],
            ),
        )
    const checkpoint = await save(-12)
    const staging = await repository.readCheckpoint(sessionId, {
        episodeId: entry.episodeId,
        entry: entryRef,
        checkpoint,
    })
    assert.deepEqual(staging.operations[0].edits, [
        { kind: "change-compression-savings", tokens: -12 },
    ])
    const state = createSessionState()
    state.stats.totalPruneTokens = 20
    state.stats.pruneTokenCounter = 7
    await applyHousekeepingStaging(state, entry, staging)
    assert.equal(state.stats.totalPruneTokens, 8)
    assert.equal(state.stats.pruneTokenCounter, 7)
    await assert.rejects(save(Infinity))
})

function block(blockId: number, runId: number, anchorMessageId: string): CompressionBlock {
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
        createdAt: blockId,
        summary: `Summary ${blockId}`,
        summaryVersions: [`Summary ${blockId}`],
        activeVersionIndex: 1,
    }
}

function createEntry(episodeId = EPISODE_ID): HousekeepingEntry {
    return {
        episodeId,
        memo: ["Committed."],
        blocks: [block(1, 1, "m1")],
    }
}

function housekeepingDir(sessionId: string): string {
    return join(STORAGE_DIR, "housekeeping", encodeURIComponent(sessionId))
}

function entryPath(sessionId: string, id: string): string {
    return join(housekeepingDir(sessionId), `${id}.entry.json.gz`)
}

function checkpointPath(sessionId: string, id: string): string {
    return join(housekeepingDir(sessionId), `${id}.checkpoint.json.gz`)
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

async function persistValidEpisode(
    repository: ReturnType<typeof createHousekeepingRepository>,
    sessionId: string,
) {
    const entry = createEntry()
    const entryRef = await repository.persistEntry(sessionId, entry)
    const checkpoint = await repository.persistCheckpoint(
        sessionId,
        EPISODE_ID,
        entryRef,
        stagingOf([], []),
    )
    const episode: HousekeepingEpisodeRef = { episodeId: EPISODE_ID, entry: entryRef, checkpoint }
    return { entry, entryRef, checkpoint, episode }
}

test("entry roundtrip returns an owned baseline and isolates sessions", async () => {
    const sessionId = "session/entry-roundtrip"
    const repository = createHousekeepingRepository()
    const entry = createEntry()
    const expected = structuredClone(entry)

    const ref = await repository.persistEntry(sessionId, entry)
    assert.equal(ref.kind, "entry")
    assert.match(ref.id, UUID_PATTERN)

    const firstRead = await repository.readEntry(sessionId, EPISODE_ID, ref)
    assert.deepEqual(firstRead, expected)

    entry.memo!.push("Supplied mutation.")
    entry.blocks[0]!.summary = "Supplied mutation."
    firstRead.memo!.push("Read mutation.")
    firstRead.blocks[0]!.summary = "Read mutation."

    assert.deepEqual(await repository.readEntry(sessionId, EPISODE_ID, ref), expected)

    const secondRepository = createHousekeepingRepository()
    assert.deepEqual(await secondRepository.readEntry(sessionId, EPISODE_ID, ref), expected)

    await assert.rejects(repository.readEntry("session/entry-other", EPISODE_ID, ref))
})

test("checkpoint restoration preserves resolved compression coverage and accounting", async () => {
    const sessionId = "session/compression-creation"
    const repository = createHousekeepingRepository()
    const { entryRef } = await persistValidEpisode(repository, sessionId)
    const created = block(2, 3, "m2")
    created.directMessageIds = ["m2"]
    created.effectiveMessageIds = ["m1", "m2"]
    created.consumedBlockIds = [1]
    created.createdAt = 456
    created.compressedTokens = 30
    const creation: CompressionCreation = {
        block: created,
        selectedMessages: [{ messageId: "m2", tokenCount: 30 }],
        inheritedMessageIds: ["m1"],
        pruneTokens: 37,
    }
    const edit = { kind: "create-block" as const, ...creation }
    const staging = stagingOf([], [operation("m-compress", "c-compress", "Staged.", [edit])])
    const expected = structuredClone(staging)
    const checkpoint = await repository.persistCheckpoint(sessionId, EPISODE_ID, entryRef, staging)
    const restored = await repository.readCheckpoint(sessionId, {
        episodeId: EPISODE_ID,
        entry: entryRef,
        checkpoint,
    })
    assert.deepEqual(restored, expected)
    const restoredEdit = restored.operations[0]!.edits[0]!
    assert.equal(restoredEdit.kind, "create-block")
    if (restoredEdit.kind !== "create-block") throw new Error("Expected compression creation")
    const state = createSessionState()
    const parent = block(1, 1, "m1")
    parent.active = true
    parent.effectiveMessageIds = ["m1"]
    parent.directMessageIds = ["m1"]
    applyCompressionCreation(state, {
        block: parent,
        selectedMessages: [{ messageId: "m1", tokenCount: 20 }],
        inheritedMessageIds: [],
        pruneTokens: 20,
    })
    applyCompressionCreation(state, restoredEdit)
    assert.equal(state.stats.totalPruneTokens, 57)
    assert.equal(state.prune.messages.blocksById.get(1)!.deactivatedAt, 456)
    assert.deepEqual(state.prune.messages.byMessageId.get("m1")!.activeBlockIds, [2])
    assert.deepEqual(state.prune.messages.byMessageId.get("m2"), {
        tokenCount: 30,
        allBlockIds: [2],
        activeBlockIds: [2],
    })
    assert.deepEqual(staging, expected)
    for (const changes of [
        { selectedMessages: undefined },
        { selectedMessages: [{ messageId: "m2", tokenCount: -1 }] },
        { inheritedMessageIds: undefined },
        { pruneTokens: Number.POSITIVE_INFINITY },
    ]) {
        await assert.rejects(
            repository.persistCheckpoint(
                sessionId,
                EPISODE_ID,
                entryRef,
                stagingOf(
                    [],
                    [
                        operation("m-invalid", "c-invalid", "", [
                            { ...edit, ...changes } as HousekeepingEdit,
                        ]),
                    ],
                ),
            ),
        )
    }
})

test("checkpoints are self-contained across accepted operations", async () => {
    const sessionId = "session/checkpoints"
    const repository = createHousekeepingRepository()
    const entry = createEntry()
    const entryRef = await repository.persistEntry(sessionId, entry)

    const alpha = appendMemo("Alpha")
    const beta = appendMemo("Beta")
    const operationA = operation("m-a", "c-a", "A result.", [alpha])
    const operationB = operation("m-b", "c-b", "", [beta])
    const stagingA = stagingOf([], [operationA])
    const stagingB = stagingOf([], [operationA, operationB], {
        entries: [{ blockId: 1, runId: 1, summary: "Summary 1", summaryTokens: 21 }],
        topic: "Batch 1",
    })

    const checkpointA = await repository.persistCheckpoint(
        sessionId,
        EPISODE_ID,
        entryRef,
        stagingA,
    )
    const checkpointB = await repository.persistCheckpoint(
        sessionId,
        EPISODE_ID,
        entryRef,
        stagingB,
    )
    assert.equal(checkpointB.kind, "checkpoint")
    assert.match(checkpointB.id, UUID_PATTERN)

    await rm(checkpointPath(sessionId, checkpointA.id), { force: true })

    const episodeB: HousekeepingEpisodeRef = {
        episodeId: EPISODE_ID,
        entry: entryRef,
        checkpoint: checkpointB,
    }
    const restoredStaging = await repository.readCheckpoint(sessionId, episodeB)
    assert.deepEqual(restoredStaging, stagingB)

    const restoredEntry = await repository.readEntry(sessionId, EPISODE_ID, entryRef)
    const workingMemo = await readWorkingMemo(
        async () => restoredEntry.memo,
        memoEdits([
            ...restoredStaging.entryEdits,
            ...restoredStaging.operations.flatMap((operation) => operation.edits),
        ]),
    )
    assert.deepEqual(workingMemo, ["Committed.", "Alpha", "Beta"])
    assert.equal(
        (workingMemo ?? []).filter((item): item is string => typeof item === "string").join("\n"),
        "Committed.\nAlpha\nBeta",
    )

    assert.equal(
        await repository.readSavedOperationResult(
            sessionId,
            episodeB,
            operationA.messageId,
            operationA.callId,
        ),
        "A result.",
    )
    assert.equal(
        await repository.readSavedOperationResult(
            sessionId,
            episodeB,
            operationB.messageId,
            operationB.callId,
        ),
        "",
    )
    assert.equal(
        await repository.readSavedOperationResult(sessionId, episodeB, "m-unknown", "c-unknown"),
        undefined,
    )
})

test("association and restore reject mismatched identities and invalid payloads", async () => {
    const repository = createHousekeepingRepository()
    const identitySession = "session/errors-identity"
    const identity = await persistValidEpisode(repository, identitySession)

    await assert.rejects(repository.readEntry(identitySession, "episode-other", identity.entryRef))
    await assert.rejects(
        repository.readCheckpoint(identitySession, {
            ...identity.episode,
            episodeId: "episode-other",
        }),
    )
    await assert.rejects(
        repository.readCheckpoint(identitySession, {
            ...identity.episode,
            entry: { kind: "entry", id: randomUUID() },
        }),
    )
    await assert.rejects(
        repository.readEntry(identitySession, EPISODE_ID, {
            kind: "entry",
            id: randomUUID(),
        }),
    )
    await assert.rejects(
        repository.readCheckpoint(identitySession, {
            ...identity.episode,
            checkpoint: { kind: "checkpoint", id: randomUUID() },
        }),
    )

    const malformedSession = "session/errors-malformed"
    const malformed = await persistValidEpisode(repository, malformedSession)
    await writeFile(entryPath(malformedSession, malformed.entryRef.id), "not gzip data")
    await assert.rejects(repository.readEntry(malformedSession, EPISODE_ID, malformed.entryRef))

    const invalidStagingSession = "session/errors-invalid-staging"
    const invalidStaging = await persistValidEpisode(repository, invalidStagingSession)
    await mkdir(housekeepingDir(invalidStagingSession), { recursive: true })
    const stagingPath = checkpointPath(invalidStagingSession, invalidStaging.checkpoint.id)
    await writeFile(
        stagingPath,
        gzipSync(
            JSON.stringify({
                episodeId: EPISODE_ID,
                entryId: invalidStaging.entryRef.id,
                staging: { entryEdits: 5, operations: [], compressionReport: { entries: [] } },
            }),
        ),
    )
    await assert.rejects(repository.readCheckpoint(invalidStagingSession, invalidStaging.episode))
    await writeFile(
        stagingPath,
        gzipSync(
            JSON.stringify({
                episodeId: EPISODE_ID,
                entryId: invalidStaging.entryRef.id,
                staging: {
                    entryEdits: [{ kind: "unknown-edit" }],
                    operations: [],
                    compressionReport: { entries: [] },
                },
            }),
        ),
    )
    await assert.rejects(repository.readCheckpoint(invalidStagingSession, invalidStaging.episode))

    const invalidMemoSession = "session/errors-invalid-memo"
    const invalidMemo = await persistValidEpisode(repository, invalidMemoSession)
    await mkdir(housekeepingDir(invalidMemoSession), { recursive: true })
    const memoPath = entryPath(invalidMemoSession, invalidMemo.entryRef.id)
    await writeFile(
        memoPath,
        gzipSync(JSON.stringify({ episodeId: EPISODE_ID, memo: 5, blocks: [] })),
    )
    await assert.rejects(repository.readEntry(invalidMemoSession, EPISODE_ID, invalidMemo.entryRef))

    const invalidBlockSession = "session/errors-invalid-block"
    const invalidBlock = await persistValidEpisode(repository, invalidBlockSession)
    await mkdir(housekeepingDir(invalidBlockSession), { recursive: true })
    await writeFile(
        entryPath(invalidBlockSession, invalidBlock.entryRef.id),
        gzipSync(
            JSON.stringify({
                episodeId: EPISODE_ID,
                memo: null,
                blocks: [{ blockId: "not-a-number" }],
            }),
        ),
    )
    await assert.rejects(
        repository.readEntry(invalidBlockSession, EPISODE_ID, invalidBlock.entryRef),
    )
})

test("path safety rejects unsafe identities and accepts encoded ordinary sessions", async () => {
    const repository = createHousekeepingRepository()
    const entry = createEntry()

    for (const sessionId of ["", ".", ".."]) {
        await assert.rejects(repository.persistEntry(sessionId, entry))
        await assert.rejects(
            repository.readEntry(sessionId, EPISODE_ID, {
                kind: "entry",
                id: randomUUID(),
            }),
        )
    }

    const safeSession = "session/path-safety"
    for (const id of [
        "../escape",
        "/tmp/escape",
        "not-a-uuid",
        "00000000-0000-0000-0000-000000000000",
    ]) {
        await assert.rejects(repository.readEntry(safeSession, EPISODE_ID, { kind: "entry", id }))
        await assert.rejects(
            repository.readCheckpoint(safeSession, {
                episodeId: EPISODE_ID,
                entry: { kind: "checkpoint", id } as unknown as HousekeepingEntryRef,
                checkpoint: { kind: "checkpoint", id },
            }),
        )
    }
    await assert.rejects(
        repository.readCheckpoint(safeSession, {
            episodeId: EPISODE_ID,
            entry: { kind: "entry", id: randomUUID() },
            checkpoint: { kind: "entry", id: randomUUID() } as unknown as HousekeepingCheckpointRef,
        }),
    )
    await assert.rejects(readFile(join(STORAGE_DIR, "housekeeping", "escape.entry.json.gz")))
    await assert.rejects(readFile(join(STORAGE_DIR, "housekeeping", "escape.checkpoint.json.gz")))

    const encodedSession = "session/with space"
    const ref = await repository.persistEntry(encodedSession, entry)
    assert.deepEqual(await repository.readEntry(encodedSession, EPISODE_ID, ref), entry)
    assert.ok((await readFile(entryPath(encodedSession, ref.id))).length > 0)
})

test("atomic publication failure leaves the prior checkpoint readable and retries", async (t) => {
    const sessionId = "session/atomic-publication"
    const repository = createHousekeepingRepository()
    const entry = createEntry()
    const entryRef = await repository.persistEntry(sessionId, entry)

    const alpha = appendMemo("Alpha")
    const beta = appendMemo("Beta")
    const operationA = operation("m-a", "c-a", "A result.", [alpha])
    const operationB = operation("m-b", "c-b", "B result.", [beta])
    const stagingA = stagingOf([], [operationA])
    const stagingB = stagingOf([], [operationA, operationB])

    const checkpointA = await repository.persistCheckpoint(
        sessionId,
        EPISODE_ID,
        entryRef,
        stagingA,
    )
    const episodeA: HousekeepingEpisodeRef = {
        episodeId: EPISODE_ID,
        entry: entryRef,
        checkpoint: checkpointA,
    }

    const originalRename = fsPromises.rename
    let renameCalls = 0
    fsPromises.rename = (async () => {
        renameCalls += 1
        throw new Error("rename blocked")
    }) as typeof fsPromises.rename
    syncBuiltinESMExports()
    t.after(() => {
        fsPromises.rename = originalRename
        syncBuiltinESMExports()
    })

    await assert.rejects(repository.persistCheckpoint(sessionId, EPISODE_ID, entryRef, stagingB))
    assert.ok(renameCalls > 0)
    assert.deepEqual(await repository.readCheckpoint(sessionId, episodeA), stagingA)

    fsPromises.rename = originalRename
    syncBuiltinESMExports()

    const checkpointB = await repository.persistCheckpoint(
        sessionId,
        EPISODE_ID,
        entryRef,
        stagingB,
    )
    const episodeB: HousekeepingEpisodeRef = {
        episodeId: EPISODE_ID,
        entry: entryRef,
        checkpoint: checkpointB,
    }
    assert.deepEqual(await repository.readCheckpoint(sessionId, episodeB), stagingB)
    assert.equal(
        await repository.readSavedOperationResult(
            sessionId,
            episodeB,
            operationB.messageId,
            operationB.callId,
        ),
        "B result.",
    )
})

function applicationSkill(name: string, callId: string): SkillContext {
    return {
        name,
        callId,
        input: { name },
        title: `${name} title`,
        output: `${name} output`,
        metadata: { source: "test" },
    }
}

function emptyApplication(): HousekeepingApplication {
    return {
        creations: [],
        tools: [],
        blocks: [],
        removedAnchors: { contextLimit: [], turn: [], iteration: [] },
        accounting: { totalPruneTokens: 0, pruneTokenCounter: 0 },
    }
}

function applicationWithAccounting(
    totalPruneTokens: number,
    pruneTokenCounter: number,
): HousekeepingApplication {
    return {
        ...emptyApplication(),
        accounting: { totalPruneTokens, pruneTokenCounter },
    }
}

function applicationPath(sessionId: string, id: string): string {
    return join(housekeepingDir(sessionId), `${id}.application.json.gz`)
}

function canonicalApplication(application: HousekeepingApplication): HousekeepingApplication {
    return {
        ...application,
        blocks: application.blocks.map((change) => {
            const entries = Object.entries(change).filter(([, value]) => value !== undefined)
            return Object.fromEntries(entries) as HousekeepingApplication["blocks"][number]
        }),
    }
}

test("application roundtrip preserves named details, ownership and reversal", async () => {
    const sessionId = "session/application-roundtrip"
    const parent = block(1, 1, "m1")
    parent.active = true
    parent.summary = "Original."
    parent.summaryVersions = []
    parent.activeVersionIndex = 1
    parent.effectiveMessageIds = ["m1"]
    parent.directMessageIds = ["m1"]
    parent.startId = "m1"
    parent.endId = "m0001"
    parent.compressedTokens = 20
    parent.summaryTokens = 5

    const state = createSessionState()
    applyCompressionCreation(state, {
        block: structuredClone(parent),
        selectedMessages: [{ messageId: "m1", tokenCount: 20 }],
        inheritedMessageIds: [],
        pruneTokens: 20,
    })
    state.stats.pruneTokenCounter = 7
    state.memo = ["Committed."]
    state.nudges.contextLimitAnchors = new Set(["anchor-before"])
    state.nudges.turnNudgeAnchors = new Set(["anchor-turn"])
    state.nudges.iterationNudgeAnchors = new Set(["anchor-iteration"])
    state.loadedSkills = [applicationSkill("New", "call-new")]
    state.protectedSkills = [applicationSkill("Old", "call-old")]

    const entry: HousekeepingEntry = {
        episodeId: EPISODE_ID,
        memo: ["Committed."],
        blocks: [structuredClone(parent)],
    }
    const created = block(2, 3, "m2")
    created.createdAt = 456
    created.summary = "Resolved summary."
    created.summaryVersions = []
    created.activeVersionIndex = 1
    created.effectiveMessageIds = ["m2", "m1"]
    created.directMessageIds = ["m2"]
    created.includedBlockIds = [1]
    created.consumedBlockIds = [1]
    created.startId = "m2"
    created.endId = "m2"
    created.compressedTokens = 30
    created.summaryTokens = 8
    const creation: CompressionCreation = {
        block: created,
        selectedMessages: [{ messageId: "m2", tokenCount: 30 }],
        inheritedMessageIds: ["m1"],
        pruneTokens: 37,
    }
    const staging = stagingOf(
        [appendMemo("Alpha")],
        [
            operation("m-application", "c-application", "Staged.", [
                { kind: "create-block", ...structuredClone(creation) },
                { kind: "append-summary", blockId: 1, text: " Tail." },
                { kind: "replace-summary", blockId: 1, document: "Resolved." },
                { kind: "expand-coverage", blockId: 1, endId: "m0002", messageIds: ["m2"] },
                { kind: "select-version", blockId: 1, version: 2 },
            ]),
        ],
    )

    const application = await applyHousekeepingStaging(state, entry, staging)
    const parentChange = application.blocks.find((change) => change.blockId === 1)
    assert.ok(parentChange, "block 1 change is recorded")
    parentChange.deactivatedByBlockId = { before: undefined, after: 2 }

    assert.deepEqual(parentChange.deactivatedAt, { before: undefined, after: 456 })
    assert.equal(application.accounting.pruneTokenCounter, -7)
    assert.deepEqual(application.memo, {
        before: ["Committed."],
        after: ["Committed.", "Alpha"],
    })

    const repository = createHousekeepingRepository()
    const entryRef = await repository.persistEntry(sessionId, entry)
    const checkpoint = await repository.persistCheckpoint(sessionId, EPISODE_ID, entryRef, staging)
    const episode: HousekeepingEpisodeRef = { episodeId: EPISODE_ID, entry: entryRef, checkpoint }
    const applicationRef: HousekeepingApplicationRef = await repository.persistApplication(
        sessionId,
        episode,
        application,
    )
    assert.equal(applicationRef.kind, "application")
    assert.match(applicationRef.id, UUID_PATTERN)

    const fresh = createHousekeepingRepository()
    const firstRead = await fresh.readApplication(sessionId, episode, applicationRef)
    assert.deepEqual(canonicalApplication(firstRead), canonicalApplication(application))

    const firstParent = firstRead.blocks.find((change) => change.blockId === 1)
    assert.ok(firstParent, "restored block 1 change is present")
    assert.ok(firstParent.deactivatedAt, "restored deactivatedAt pair is present")
    assert.equal("before" in firstParent.deactivatedAt, true)
    assert.equal(firstParent.deactivatedAt.before, undefined)
    assert.ok(firstParent.deactivatedByBlockId, "restored deactivatedByBlockId pair is present")
    assert.equal("before" in firstParent.deactivatedByBlockId, true)
    assert.equal(firstParent.deactivatedByBlockId.before, undefined)
    assert.equal(firstParent.deactivatedByBlockId.after, 2)
    assert.equal(firstRead.accounting.pruneTokenCounter, -7)

    assert.ok(firstRead.memo)
    firstRead.memo.after.push("mutated")
    firstRead.creations[0]!.block.summary = "mutated"
    firstParent.summaryVersions!.after.push("mutated")

    const secondRead = await fresh.readApplication(sessionId, episode, applicationRef)
    assert.deepEqual(canonicalApplication(secondRead), canonicalApplication(application))

    const candidate = structuredClone(state)
    candidate.prune.messages.blocksById.get(1)!.deactivatedByBlockId = 2

    restoreHousekeepingApplication(candidate, secondRead, "undo")
    assert.deepEqual(candidate.memo, ["Committed."])
    assert.equal(
        (candidate.memo ?? [])
            .filter((item): item is string => typeof item === "string")
            .join("\n"),
        "Committed.",
    )
    assert.deepEqual(candidate.prune.messages.blocksById.get(1)!.summaryVersions, [])
    assert.equal(candidate.prune.messages.blocksById.get(1)!.activeVersionIndex, 1)
    assert.equal(candidate.prune.messages.blocksById.has(2), false)
    assert.deepEqual([...candidate.nudges.contextLimitAnchors], ["anchor-before"])
    assert.deepEqual([...candidate.nudges.turnNudgeAnchors], ["anchor-turn"])
    assert.deepEqual([...candidate.nudges.iterationNudgeAnchors], ["anchor-iteration"])
    assert.equal(candidate.prune.messages.blocksById.get(1)!.deactivatedAt, undefined)
    assert.equal(candidate.prune.messages.blocksById.get(1)!.deactivatedByBlockId, undefined)
    assert.equal(candidate.stats.totalPruneTokens, 20)
    assert.equal(candidate.stats.pruneTokenCounter, 7)

    restoreHousekeepingApplication(candidate, secondRead, "redo")
    assert.deepEqual(candidate.memo, ["Committed.", "Alpha"])
    assert.equal(
        (candidate.memo ?? [])
            .filter((item): item is string => typeof item === "string")
            .join("\n"),
        "Committed.\nAlpha",
    )
    assert.deepEqual(candidate.prune.messages.blocksById.get(1)!.summaryVersions, ["Resolved."])
    assert.equal(candidate.prune.messages.blocksById.get(1)!.activeVersionIndex, 2)
    assert.equal(candidate.prune.messages.blocksById.get(1)!.deactivatedAt, 456)
    assert.equal(candidate.prune.messages.blocksById.get(1)!.deactivatedByBlockId, 2)
    assert.ok(candidate.prune.messages.blocksById.has(2))
    assert.equal(candidate.nudges.contextLimitAnchors.size, 0)
    assert.equal(candidate.nudges.turnNudgeAnchors.size, 0)
    assert.equal(candidate.nudges.iterationNudgeAnchors.size, 0)
    assert.equal(candidate.stats.totalPruneTokens, 57)
    assert.equal(candidate.stats.pruneTokenCounter, 0)
})

test("application association, read and validation failures reject", async () => {
    const repository = createHousekeepingRepository()

    const identitySession = "session/application-errors-identity"
    const identity = await persistValidEpisode(repository, identitySession)
    const identityApplication = emptyApplication()
    const identityRef: HousekeepingApplicationRef = await repository.persistApplication(
        identitySession,
        identity.episode,
        identityApplication,
    )

    await assert.rejects(
        repository.readApplication(
            identitySession,
            { ...identity.episode, episodeId: "episode-other" },
            identityRef,
        ),
    )
    await assert.rejects(
        repository.readApplication(
            identitySession,
            { ...identity.episode, entry: { kind: "entry", id: randomUUID() } },
            identityRef,
        ),
    )
    await assert.rejects(
        repository.readApplication(
            identitySession,
            { ...identity.episode, checkpoint: { kind: "checkpoint", id: randomUUID() } },
            identityRef,
        ),
    )
    await assert.rejects(
        repository.readApplication(identitySession, identity.episode, {
            kind: "application",
            id: randomUUID(),
        }),
    )

    const malformedSession = "session/application-errors-malformed"
    const malformed = await persistValidEpisode(repository, malformedSession)
    const malformedRef = await repository.persistApplication(
        malformedSession,
        malformed.episode,
        emptyApplication(),
    )
    await writeFile(applicationPath(malformedSession, malformedRef.id), "not gzip data")
    await assert.rejects(
        repository.readApplication(malformedSession, malformed.episode, malformedRef),
    )

    const accountingSession = "session/application-errors-accounting"
    const accounting = await persistValidEpisode(repository, accountingSession)
    const accountingRef = await repository.persistApplication(
        accountingSession,
        accounting.episode,
        emptyApplication(),
    )
    await writeFile(
        applicationPath(accountingSession, accountingRef.id),
        gzipSync(
            JSON.stringify({
                episodeId: EPISODE_ID,
                entryId: accounting.entryRef.id,
                checkpointId: accounting.checkpoint.id,
                application: {
                    ...emptyApplication(),
                    accounting: { totalPruneTokens: "not-a-number", pruneTokenCounter: 0 },
                },
            }),
        ),
    )
    await assert.rejects(
        repository.readApplication(accountingSession, accounting.episode, accountingRef),
    )

    const malformedPair = {
        ...emptyApplication(),
        blocks: [{ blockId: 1, summary: { before: 5, after: "not numeric before" } }],
    } as unknown as HousekeepingApplication
    await assert.rejects(
        repository.persistApplication(identitySession, identity.episode, malformedPair),
    )
})

test("application atomic publication failure leaves the prior application readable and retries", async (t) => {
    const sessionId = "session/application-atomic-publication"
    const repository = createHousekeepingRepository()
    const { episode } = await persistValidEpisode(repository, sessionId)

    const firstApplication = applicationWithAccounting(11, -3)
    const secondApplication = applicationWithAccounting(22, -4)
    const firstRef = await repository.persistApplication(sessionId, episode, firstApplication)

    const originalRename = fsPromises.rename
    let renameCalls = 0
    fsPromises.rename = (async () => {
        renameCalls += 1
        throw new Error("rename blocked")
    }) as typeof fsPromises.rename
    syncBuiltinESMExports()
    t.after(() => {
        fsPromises.rename = originalRename
        syncBuiltinESMExports()
    })

    await assert.rejects(repository.persistApplication(sessionId, episode, secondApplication))
    assert.ok(renameCalls > 0)
    assert.deepEqual(
        (await repository.readApplication(sessionId, episode, firstRef)).accounting,
        firstApplication.accounting,
    )

    fsPromises.rename = originalRename
    syncBuiltinESMExports()

    const secondRef = await repository.persistApplication(sessionId, episode, secondApplication)
    assert.deepEqual(
        (await repository.readApplication(sessionId, episode, secondRef)).accounting,
        secondApplication.accounting,
    )
})
