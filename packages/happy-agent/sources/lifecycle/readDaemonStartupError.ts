import { open, stat } from "node:fs/promises";

const MAX_READ_BYTES = 256 * 1024;
const MAX_ERROR_LENGTH = 500;
// `Error: …`, `LibsqlError: SQLITE_NOTADB: …`, Bun's `error: …`, a `panic: …`, and the
// supervisor's own failure to launch the daemon.
const ERROR_LINE =
    /^(?:[A-Za-z]*(?:Error|error)\b[^:\n]*|panic[^:\n]*|supervisor: could not start the daemon):\s*\S/;

/** The daemon log's current size, where the output of a start about to begin will be appended. */
export async function daemonLogOffset(logPath: string): Promise<number> {
    try {
        return (await stat(logPath)).size;
    } catch {
        return 0;
    }
}

/**
 * The last error the daemon printed to its log after `offset`, such as
 * `Error: The Happy agent store is already owned by process 812.`, so a failed start can say why
 * instead of only pointing at the log. Stack frames and supervisor lines are skipped.
 */
export async function readDaemonStartupError(
    logPath: string,
    offset: number,
): Promise<string | undefined> {
    let text: string;
    try {
        const file = await open(logPath, "r");
        try {
            const size = (await file.stat()).size;
            // A rotation during the start leaves a shorter file; read it whole.
            const start = Math.max(size < offset ? 0 : offset, size - MAX_READ_BYTES);
            const buffer = Buffer.alloc(size - start);
            await file.read(buffer, 0, buffer.length, start);
            text = buffer.toString("utf8");
        } finally {
            await file.close();
        }
    } catch {
        return undefined;
    }
    const line = text
        .split(/\r?\n/)
        .reverse()
        .find((candidate) => ERROR_LINE.test(candidate));
    if (line === undefined) return undefined;
    const trimmed = line.trim();
    const characters = Array.from(trimmed);
    return characters.length > MAX_ERROR_LENGTH
        ? `${characters.slice(0, MAX_ERROR_LENGTH - 1).join("")}…`
        : trimmed;
}
