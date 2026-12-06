import * as fs from "fs/promises"
import { randomUUID } from "crypto"
import { gzip, gunzip } from "zlib"
import { promisify } from "util"
import { join } from "path"
import type { Memo } from "../memo"
import type { CompressionBlock } from "../state/types"
import { isRecord } from "../state/housekeeping-draft-codec"
import {
    isHousekeepingRefId,
    readPayloadFile,
    sessionDirectory,
    writeAtomicFile,
} from "../state/housekeeping-files"
import type { HousekeepingApplication } from "./application"
import { restoreHousekeepingApplication } from "./application-persistence"
import type { HousekeepingStaging } from "./staging"
import { restoreHousekeepingEntry, restoreHousekeepingStaging } from "./staging-persistence"

export interface HousekeepingEntry {
    episodeId: string
    memo: Memo | null
    blocks: CompressionBlock[]
}

export interface HousekeepingEntryRef {
    kind: "entry"
    id: string
}

export interface HousekeepingCheckpointRef {
    kind: "checkpoint"
    id: string
}

export interface HousekeepingEpisodeRef {
    episodeId: string
    entry: HousekeepingEntryRef
    checkpoint: HousekeepingCheckpointRef
}

export interface HousekeepingApplicationRef {
    kind: "application"
    id: string
}

export interface HousekeepingRepository {
    persistEntry(sessionId: string, entry: HousekeepingEntry): Promise<HousekeepingEntryRef>
    readEntry(
        sessionId: string,
        episodeId: string,
        ref: HousekeepingEntryRef,
    ): Promise<HousekeepingEntry>
    persistCheckpoint(
        sessionId: string,
        episodeId: string,
        entry: HousekeepingEntryRef,
        staging: HousekeepingStaging,
    ): Promise<HousekeepingCheckpointRef>
    readCheckpoint(sessionId: string, episode: HousekeepingEpisodeRef): Promise<HousekeepingStaging>
    persistApplication(
        sessionId: string,
        episode: HousekeepingEpisodeRef,
        application: HousekeepingApplication,
    ): Promise<HousekeepingApplicationRef>
    readApplication(
        sessionId: string,
        episode: HousekeepingEpisodeRef,
        ref: HousekeepingApplicationRef,
    ): Promise<HousekeepingApplication>
    readSavedOperationResult(
        sessionId: string,
        episode: HousekeepingEpisodeRef,
        messageId: string,
        callId: string,
    ): Promise<string | undefined>
}

const gzipAsync = promisify(gzip)
const gunzipAsync = promisify(gunzip)

function invalid(detail: string): never {
    throw new Error(detail)
}

function entryRefFrom(value: unknown): HousekeepingEntryRef {
    if (!isRecord(value) || value.kind !== "entry" || !isHousekeepingRefId(value.id))
        invalid("Invalid housekeeping entry reference: an entry UUID reference is required.")
    return { kind: "entry", id: value.id }
}

function checkpointRefFrom(value: unknown): HousekeepingCheckpointRef {
    if (!isRecord(value) || value.kind !== "checkpoint" || !isHousekeepingRefId(value.id))
        invalid(
            "Invalid housekeeping checkpoint reference: a checkpoint UUID reference is required.",
        )
    return { kind: "checkpoint", id: value.id }
}

async function writeCompressedJson(
    directory: string,
    fileName: string,
    payload: unknown,
): Promise<void> {
    const compressed = await gzipAsync(Buffer.from(JSON.stringify(payload), "utf-8"))
    await fs.mkdir(directory, { recursive: true })
    await writeAtomicFile(join(directory, fileName), compressed)
}

async function readCompressedJson(filePath: string, label: string): Promise<unknown> {
    const content = await readPayloadFile(
        filePath,
        `Housekeeping ${label} at ${filePath} was not found.`,
        `Failed to read housekeeping ${label} at ${filePath}.`,
    )
    let decompressed: string
    try {
        decompressed = (await gunzipAsync(content)).toString("utf-8")
    } catch (error) {
        throw new Error(`Malformed compressed JSON in housekeeping ${label}.`, {
            cause: error,
        })
    }
    try {
        return JSON.parse(decompressed)
    } catch (error) {
        throw new Error(`Malformed JSON in housekeeping ${label}.`, { cause: error })
    }
}

async function persistEntry(
    sessionId: string,
    entry: HousekeepingEntry,
): Promise<HousekeepingEntryRef> {
    const restored = restoreHousekeepingEntry(entry)
    const directory = sessionDirectory(sessionId)
    const id = randomUUID()
    await writeCompressedJson(directory, `${id}.entry.json.gz`, {
        episodeId: restored.episodeId,
        memo: restored.memo,
        blocks: restored.blocks,
    })
    return { kind: "entry", id }
}

async function readEntry(
    sessionId: string,
    episodeId: string,
    ref: HousekeepingEntryRef,
): Promise<HousekeepingEntry> {
    const entryRef = entryRefFrom(ref)
    if (typeof episodeId !== "string" || episodeId.length === 0)
        invalid("Housekeeping entry episodeId must be a nonempty string.")
    const directory = sessionDirectory(sessionId)
    const payload = await readCompressedJson(
        join(directory, `${entryRef.id}.entry.json.gz`),
        `entry ${entryRef.id}`,
    )
    const entry = restoreHousekeepingEntry(payload)
    if (entry.episodeId !== episodeId)
        invalid(
            `Housekeeping entry ${entryRef.id} belongs to episode ${entry.episodeId}, not ${episodeId}.`,
        )
    return entry
}

async function persistCheckpoint(
    sessionId: string,
    episodeId: string,
    entry: HousekeepingEntryRef,
    staging: HousekeepingStaging,
): Promise<HousekeepingCheckpointRef> {
    if (typeof episodeId !== "string" || episodeId.length === 0)
        invalid("Housekeeping checkpoint episodeId must be a nonempty string.")
    const entryRef = entryRefFrom(entry)
    const restored = restoreHousekeepingStaging(staging)
    const directory = sessionDirectory(sessionId)
    const id = randomUUID()
    await writeCompressedJson(directory, `${id}.checkpoint.json.gz`, {
        episodeId,
        entryId: entryRef.id,
        staging: restored,
    })
    return { kind: "checkpoint", id }
}

async function readCheckpoint(
    sessionId: string,
    episode: HousekeepingEpisodeRef,
): Promise<HousekeepingStaging> {
    if (!isRecord(episode)) invalid("Housekeeping episode reference is not an object.")
    if (typeof episode.episodeId !== "string" || episode.episodeId.length === 0)
        invalid("Housekeeping checkpoint episodeId must be a nonempty string.")
    const entryRef = entryRefFrom(episode.entry)
    const checkpointRef = checkpointRefFrom(episode.checkpoint)
    const directory = sessionDirectory(sessionId)
    const payload = await readCompressedJson(
        join(directory, `${checkpointRef.id}.checkpoint.json.gz`),
        `checkpoint ${checkpointRef.id}`,
    )
    if (!isRecord(payload)) invalid("Housekeeping checkpoint payload is not an object.")
    if (payload.episodeId !== episode.episodeId)
        invalid(
            `Housekeeping checkpoint ${checkpointRef.id} belongs to episode ${String(payload.episodeId)}, not ${episode.episodeId}.`,
        )
    if (typeof payload.entryId !== "string" || payload.entryId !== entryRef.id)
        invalid(
            `Housekeeping checkpoint ${checkpointRef.id} refers to entry ${String(payload.entryId)}, not ${entryRef.id}.`,
        )
    return restoreHousekeepingStaging(payload.staging)
}

function applicationEpisode(episode: HousekeepingEpisodeRef) {
    if (!isRecord(episode) || typeof episode.episodeId !== "string" || !episode.episodeId.length)
        invalid("Housekeeping application episodeId must be a nonempty string.")
    return {
        episodeId: episode.episodeId,
        entryId: entryRefFrom(episode.entry).id,
        checkpointId: checkpointRefFrom(episode.checkpoint).id,
    }
}

async function persistApplication(
    sessionId: string,
    episode: HousekeepingEpisodeRef,
    application: HousekeepingApplication,
): Promise<HousekeepingApplicationRef> {
    const association = applicationEpisode(episode)
    const restored = restoreHousekeepingApplication(application)
    const id = randomUUID()
    await writeCompressedJson(sessionDirectory(sessionId), `${id}.application.json.gz`, {
        ...association,
        application: restored,
    })
    return { kind: "application", id }
}

async function readApplication(
    sessionId: string,
    episode: HousekeepingEpisodeRef,
    ref: HousekeepingApplicationRef,
): Promise<HousekeepingApplication> {
    const association = applicationEpisode(episode)
    if (!isRecord(ref) || ref.kind !== "application" || !isHousekeepingRefId(ref.id))
        invalid(
            "Invalid housekeeping application reference: an application UUID reference is required.",
        )
    const payload = await readCompressedJson(
        join(sessionDirectory(sessionId), `${ref.id}.application.json.gz`),
        `application ${ref.id}`,
    )
    if (!isRecord(payload)) invalid("Housekeeping application payload is not an object.")
    if (
        payload.episodeId !== association.episodeId ||
        payload.entryId !== association.entryId ||
        payload.checkpointId !== association.checkpointId
    )
        invalid(
            `Housekeeping application ${ref.id} does not belong to the requested episode, entry and checkpoint.`,
        )
    return restoreHousekeepingApplication(payload.application)
}

export function createHousekeepingRepository(): HousekeepingRepository {
    return {
        persistEntry,
        readEntry,
        persistCheckpoint,
        readCheckpoint,
        persistApplication,
        readApplication,
        async readSavedOperationResult(
            sessionId: string,
            episode: HousekeepingEpisodeRef,
            messageId: string,
            callId: string,
        ): Promise<string | undefined> {
            const staging = await readCheckpoint(sessionId, episode)
            for (const operation of staging.operations) {
                if (operation.messageId === messageId && operation.callId === callId)
                    return operation.result
            }
            return undefined
        },
    }
}
