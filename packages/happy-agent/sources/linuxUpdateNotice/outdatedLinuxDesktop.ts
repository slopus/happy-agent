/** The first Happy for Linux that updates itself. Its previews do too. */
const FIRST_SELF_UPDATING_VERSION = [2026, 12, 8] as const;

/**
 * Whether a request came from a Happy for Linux that cannot update itself.
 *
 * Happy's window names itself in its requests, as `Happy/2026.12.7` between the engine's and
 * Chrome's own names, and Happy forwards that to this daemon unchanged. This daemon's own version
 * says nothing: Happy updates it separately, so a current daemon often serves an old app. Source
 * builds call themselves `HappyDev` or version `0.0.0`, and every other client names neither.
 */
export function outdatedLinuxDesktop(userAgent: string | undefined): boolean {
    const match =
        /^Mozilla\/5\.0 \([^)]*\bLinux\b[^)]*\).* Happy\/(\d+)\.(\d+)\.(\d+)\S* Chrome\//u.exec(
            userAgent ?? "",
        );
    if (match === null) return false;
    const version = match.slice(1).map(Number);
    if (version.every((part) => part === 0)) return false;
    for (const [index, first] of FIRST_SELF_UPDATING_VERSION.entries()) {
        const part = version[index] ?? 0;
        if (part !== first) return part < first;
    }
    return false;
}
