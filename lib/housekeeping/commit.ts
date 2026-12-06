import type { SessionState } from "../state/types"
import type { HousekeepingWorkspace } from "./acceptance"
import { applyHousekeepingStaging } from "./application"
import type { HousekeepingApplicationRef, HousekeepingRepository } from "./repository"

export interface HousekeepingCommitDependencies {
    state: SessionState
    sessionId: string
    workspace: HousekeepingWorkspace
    baseRevision: number
    repository: HousekeepingRepository
    persistSession(candidate: SessionState, application: HousekeepingApplicationRef): Promise<void>
}

export async function persistHousekeepingCommit(
    dependencies: HousekeepingCommitDependencies,
): Promise<{ candidate: SessionState; application: HousekeepingApplicationRef }> {
    const { state, sessionId, repository, baseRevision } = dependencies
    if (state.contentRevision !== baseRevision) {
        throw new Error(
            "Committed context changed during housekeeping. Re-enter housekeeping from the current session state before committing.",
        )
    }
    const { reference, staging } = structuredClone(dependencies.workspace)
    const entry = await repository.readEntry(sessionId, reference.episodeId, reference.entry)
    const candidate = structuredClone(state)
    const changes = await applyHousekeepingStaging(candidate, entry, staging)
    candidate.contentRevision = baseRevision + 1
    const application = await repository.persistApplication(sessionId, reference, changes)
    await dependencies.persistSession(candidate, application)
    return { candidate, application }
}
