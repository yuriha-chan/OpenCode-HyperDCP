import * as fs from "fs/promises"
import { randomUUID } from "crypto"
import { join } from "path"
import { STORAGE_DIR } from "../paths"

const HOUSEKEEPING_DIR = join(STORAGE_DIR, "housekeeping")
const SNAPSHOT_ID_PATTERN =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function sessionDirectory(sessionId: string): string {
    if (typeof sessionId !== "string" || sessionId.length === 0)
        throw new Error("Housekeeping draft session ID must not be empty.")
    if (sessionId === "." || sessionId === "..")
        throw new Error("Housekeeping draft session ID must not contain dot or dotdot components.")
    return join(HOUSEKEEPING_DIR, encodeURIComponent(sessionId))
}

export function isHousekeepingRefId(value: unknown): value is string {
    return typeof value === "string" && SNAPSHOT_ID_PATTERN.test(value)
}

function hasCode(error: unknown, code: string): boolean {
    return (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        (error as { code?: unknown }).code === code
    )
}

export async function writeAtomicFile(finalPath: string, data: string | Buffer): Promise<void> {
    const temporaryPath = `${finalPath}.${randomUUID()}.tmp`
    try {
        await fs.writeFile(temporaryPath, data)
        await fs.rename(temporaryPath, finalPath)
    } catch (error) {
        try {
            await fs.rm(temporaryPath, { force: true })
        } catch (cleanupError) {
            if (error instanceof Error && cleanupError instanceof Error && !error.cause)
                error.cause = cleanupError
        }
        throw error
    }
}

export async function readPayloadFile(
    filePath: string,
    missingMessage: string,
    failedMessage: string,
): Promise<Buffer> {
    try {
        return await fs.readFile(filePath)
    } catch (error) {
        if (hasCode(error, "ENOENT")) throw new Error(missingMessage, { cause: error })
        throw new Error(failedMessage, { cause: error })
    }
}
