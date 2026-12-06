import type {
    HousekeepingEpisodeRef,
    HousekeepingRepository,
} from "./repository"
import type {
    CompressionReport,
    HousekeepingEdit,
    HousekeepingStaging,
} from "./staging"

export interface HousekeepingWorkspace {
    reference: HousekeepingEpisodeRef
    staging: HousekeepingStaging
}

export interface HousekeepingAcceptance {
    result: string
    edits: HousekeepingEdit[]
    compressionReport?: CompressionReport
}

export interface HousekeepingAcceptanceDependencies {
    sessionId: string
    workspace: HousekeepingWorkspace
    repository: HousekeepingRepository
    persistWorkspace(candidate: HousekeepingWorkspace): Promise<void>
}

export interface HousekeepingOperationIdentity {
    messageId: string
    callId: string
    tool: string
    input: unknown
}

export async function acceptHousekeepingOperation(
    dependencies: HousekeepingAcceptanceDependencies,
    identity: HousekeepingOperationIdentity,
    prepare: (staging: HousekeepingStaging) => Promise<HousekeepingAcceptance>,
): Promise<string> {
    const { sessionId, workspace, repository } = dependencies
    const reference = structuredClone(workspace.reference)
    const operation = structuredClone(identity)
    const savedResult = await repository.readSavedOperationResult(
        sessionId,
        reference,
        operation.messageId,
        operation.callId,
    )
    if (savedResult !== undefined) return savedResult

    const staging = structuredClone(workspace.staging)
    const prepared = structuredClone(await prepare(structuredClone(staging)))
    staging.operations.push({
        ...operation,
        result: prepared.result,
        edits: prepared.edits,
    })
    if (prepared.compressionReport) {
        staging.compressionReport.entries.push(...prepared.compressionReport.entries)
        if (prepared.compressionReport.topic !== undefined)
            staging.compressionReport.topic = prepared.compressionReport.topic
    }
    const checkpoint = await repository.persistCheckpoint(
        sessionId,
        reference.episodeId,
        reference.entry,
        staging,
    )
    const candidate = {
        reference: { ...reference, checkpoint },
        staging,
    }
    await dependencies.persistWorkspace(structuredClone(candidate))
    workspace.reference = candidate.reference
    workspace.staging = candidate.staging
    return prepared.result
}
