import "./helpers/storage-env"
import assert from "node:assert/strict"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import { dirname, join } from "node:path"
import test from "node:test"
import type { WithParts } from "../lib/state"
import { getSessionFilePath } from "../lib/paths"
import { sessionDirectory } from "../lib/state/housekeeping-files"
import { createHousekeepingHarness, visibleText } from "./helpers/housekeeping"

interface CapturedFile {
    filename: string
    base64: string
}

interface ReleasedHousekeepingFixture {
    schema: string
    release: { version: string; gitHead: string }
    scenario: "active" | "completed" | "reopened"
    sessionID: string
    capture: {
        root: CapturedFile
        currentHistory: WithParts[]
        historyAfterAlpha?: WithParts[]
        historyBeforeLeave?: WithParts[]
        completedHistory?: WithParts[]
        results: Record<string, string>
        housekeepingDetail: { directoryName: string; files: CapturedFile[] }
    }
}

async function loadFixture(name: string): Promise<ReleasedHousekeepingFixture> {
    return JSON.parse(
        await readFile(new URL(`./fixtures/${name}`, import.meta.url), "utf-8"),
    ) as ReleasedHousekeepingFixture
}

async function installFixture(fixture: ReleasedHousekeepingFixture): Promise<void> {
    const rootPath = getSessionFilePath(fixture.sessionID)
    await mkdir(dirname(rootPath), { recursive: true })
    await writeFile(rootPath, Buffer.from(fixture.capture.root.base64, "base64"))
    const detailDirectory = sessionDirectory(fixture.sessionID)
    await mkdir(detailDirectory, { recursive: true })
    for (const file of fixture.capture.housekeepingDetail.files) {
        await writeFile(join(detailDirectory, file.filename), Buffer.from(file.base64, "base64"))
    }
}

async function readPersistedRoot(sessionID: string): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(getSessionFilePath(sessionID), "utf-8")) as Record<
        string,
        unknown
    >
}

function isSemanticRef(value: unknown, kind: string): boolean {
    if (typeof value !== "object" || value === null) return false
    const reference = value as { kind?: unknown; id?: unknown }
    return reference.kind === kind && typeof reference.id === "string" && reference.id.length > 0
}

function assertNoReleasedTransactionFields(root: Record<string, unknown>): void {
    const serialized = JSON.stringify(root)
    assert.equal(serialized.includes("operationResults"), false)
    assert.equal(serialized.includes("operationDraftRefs"), false)
}

function assertSemanticReferences(root: Record<string, unknown>): void {
    const references: unknown[] = []
    if (root.housekeeping) references.push(root.housekeeping)
    const history = Array.isArray(root.housekeepingHistory) ? root.housekeepingHistory : []
    for (const episode of history) {
        const reference = (episode as { reference?: unknown }).reference
        if (reference) references.push(reference)
    }
    assert.ok(references.length > 0, "expected a persisted semantic episode reference")
    for (const reference of references) {
        const entry = (reference as { entry?: unknown }).entry
        const checkpoint = (reference as { checkpoint?: unknown }).checkpoint
        assert.ok(isSemanticRef(entry, "entry"), "expected a semantic entry reference")
        assert.ok(
            isSemanticRef(checkpoint, "checkpoint"),
            "expected a semantic checkpoint reference",
        )
    }
    for (const episode of history) {
        const completed = (episode as { completed?: { application?: unknown } }).completed
        if (completed)
            assert.ok(
                isSemanticRef(completed.application, "application"),
                "expected a semantic application reference",
            )
    }
}

function semanticEpisodeReference(root: Record<string, unknown>) {
    const history = Array.isArray(root.housekeepingHistory) ? root.housekeepingHistory : []
    assert.equal(history.length, 1)
    const episode = history[0] as {
        id?: unknown
        reference?: { entry?: unknown; checkpoint?: unknown }
    }
    assert.equal(typeof episode.id, "string")
    assert.ok(isSemanticRef(episode.reference?.entry, "entry"))
    assert.ok(isSemanticRef(episode.reference?.checkpoint, "checkpoint"))
    return {
        id: episode.id as string,
        entry: (episode.reference!.entry as { id: string }).id,
        checkpoint: (episode.reference!.checkpoint as { id: string }).id,
    }
}

test("v101.1.0 active entry converts staged operations and settles on leave", async (t) => {
    const fixture = await loadFixture("v101.1.0-active-housekeeping.json")
    await installFixture(fixture)
    const h = await createHousekeepingHarness(t, {
        messages: structuredClone(fixture.capture.currentHistory),
    })

    assert.equal(await h.readMemo(), "Alpha\nBeta")

    const alphaResult = await h.run(
        "edit_memo",
        { action: "append", textItems: ["Ignored"] },
        { messageID: "alpha-message", callID: "alpha-call" },
    )
    assert.equal(alphaResult, fixture.capture.results.alpha)
    assert.equal(await h.readMemo(), "Alpha\nBeta")

    h.setHistory(structuredClone(fixture.capture.historyAfterAlpha!))
    await h.render()
    assert.equal(await h.readMemo(), "Alpha")

    const betaResult = await h.run(
        "edit_memo",
        { action: "append", textItems: ["Beta"] },
        { messageID: "beta-message", callID: "beta-call" },
    )
    assert.equal(betaResult, fixture.capture.results.beta)
    assert.equal(await h.readMemo(), "Alpha\nBeta")

    await h.run(
        "leave_housekeeping",
        { force: true },
        { messageID: "tool-message-call-2", callID: "call-2" },
    )
    await h.restart()
    assert.equal(await h.readMemo(), "Alpha\nBeta")

    const root = await readPersistedRoot(h.sessionID)
    assertNoReleasedTransactionFields(root)
    assertSemanticReferences(root)
    h.assertSessionReads()
})

test("v101.1.0 completed entry stays committed across render and restart", async (t) => {
    const fixture = await loadFixture("v101.1.0-completed-housekeeping.json")
    await installFixture(fixture)
    const h = await createHousekeepingHarness(t, {
        messages: structuredClone(fixture.capture.currentHistory),
    })

    assert.equal(await h.readMemo(), "Alpha\nBeta")
    await h.restart()
    assert.equal(await h.readMemo(), "Alpha\nBeta")

    h.setHistory(structuredClone(fixture.capture.historyBeforeLeave!))
    await h.render()
    assert.equal(await h.readMemo(), "Alpha\nBeta")
    assert.doesNotMatch(visibleText(await h.render()), /\[Memo\][\s\S]*Alpha/)

    h.setHistory(structuredClone(fixture.capture.currentHistory))
    await h.render()
    assert.equal(await h.readMemo(), "Alpha\nBeta")
    const restoredVisible = visibleText(await h.render())
    assert.equal(visibleText(await h.render()), restoredVisible)

    const referenceBeforeRestart = semanticEpisodeReference(await readPersistedRoot(h.sessionID))
    await h.restart()
    const referenceAfterRestart = semanticEpisodeReference(await readPersistedRoot(h.sessionID))
    assert.deepEqual(referenceAfterRestart, referenceBeforeRestart)
    assert.equal(await h.readMemo(), "Alpha\nBeta")
    h.assertSessionReads()
})

test("v101.1.0 reopened completed entry retains staging and can restore its completed history", async (t) => {
    const fixture = await loadFixture("v101.1.0-reopened-housekeeping.json")
    await installFixture(fixture)
    const h = await createHousekeepingHarness(t, {
        messages: structuredClone(fixture.capture.currentHistory),
    })

    assert.equal(await h.readMemo(), "Alpha\nBeta")
    assert.doesNotMatch(visibleText(await h.render()), /\[Memo\][\s\S]*Alpha/)
    await h.restart()
    assert.equal(await h.readMemo(), "Alpha\nBeta")

    h.setHistory(structuredClone(fixture.capture.historyAfterAlpha!))
    await h.render()
    assert.equal(await h.readMemo(), "Alpha")

    h.setHistory(structuredClone(fixture.capture.completedHistory!))
    await h.render()
    assert.equal(await h.readMemo(), "Alpha\nBeta")
    assert.match(visibleText(await h.render()), /\[Memo\][\s\S]*Alpha[\s\S]*Beta/)
    await h.restart()
    assert.equal(await h.readMemo(), "Alpha\nBeta")
    h.assertSessionReads()
})

for (const scenario of ["active", "completed"] as const) {
    test(`v101.1.0 ${scenario} compression retains versions and coverage through leave and history restoration`, async (t) => {
        const fixture = await loadFixture(`v101.1.0-${scenario}-compression.json`)
        await installFixture(fixture)
        const h = await createHousekeepingHarness(t, {
            messages: structuredClone(fixture.capture.currentHistory),
        })
        const assertVersions = async () => {
            assert.match(await h.versions(1, 1), /Original parser findings\./)
            assert.match(await h.versions(1, 2), /Original parser findings\. Added detail\./)
            assert.match(await h.versions(1, 3), /Rewritten parser findings\./)
            assert.equal(await h.readMemo(), "Alpha")
        }
        await assertVersions()
        if (scenario === "active") {
            assert.equal(h.ctx.state.prune.messages.blocksById.size, 0)
            assert.doesNotMatch(
                visibleText(await h.render()),
                /\[Compressed conversation section\]\nRewritten parser findings\./,
            )
            await h.leave()
        }
        const block = h.ctx.state.prune.messages.blocksById.get(1)!
        assert.equal(block.activeVersionIndex, 3)
        assert.deepEqual(block.summaryVersions, [
            "Original parser findings. Added detail.",
            "Rewritten parser findings.",
        ])
        assert.deepEqual(block.effectiveMessageIds, [
            "source-1",
            "source-2",
            "source-3",
            "source-4",
        ])
        const committedTokens = h.ctx.state.stats.totalPruneTokens
        assert.ok(committedTokens > 0)
        const completedHistory = structuredClone(h.history)
        assert.match(
            visibleText(await h.render()),
            /\[Compressed conversation section\]\nRewritten parser findings\./,
        )
        await h.restart()
        await assertVersions()
        assert.equal(h.ctx.state.stats.totalPruneTokens, committedTokens)

        h.setHistory(structuredClone(fixture.capture.historyBeforeLeave!))
        await h.render()
        assert.equal(h.ctx.state.prune.messages.blocksById.size, 0)
        assert.equal(h.ctx.state.stats.totalPruneTokens, 0)
        await assertVersions()
        assert.doesNotMatch(
            visibleText(await h.render()),
            /\[Compressed conversation section\]\nRewritten parser findings\./,
        )

        h.setHistory(completedHistory)
        await h.render()
        assert.equal(h.ctx.state.stats.totalPruneTokens, committedTokens)
        assert.deepEqual(h.ctx.state.prune.messages.blocksById.get(1)!.effectiveMessageIds, [
            "source-1",
            "source-2",
            "source-3",
            "source-4",
        ])
        await assertVersions()
        assert.match(
            visibleText(await h.render()),
            /\[Compressed conversation section\]\nRewritten parser findings\./,
        )
        h.assertSessionReads()
    })
}
