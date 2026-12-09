import { mkdir, readFile, readlink, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

/**
 * Prepares the profile before Chrome opens it.
 *
 * Chrome's password manager and address autofill answer with native bubbles that no viewer can
 * see, so they are turned off here; passwords will come from Happy's own login vault instead. The
 * last exit is marked clean so a window opened after a crash does not ask to restore it — the
 * browser restores its tabs on its own. Chrome is never running when this is called, because one
 * profile is only ever open in one Chrome.
 */
export async function prepareBrowserProfile(profile: string): Promise<void> {
    const directory = join(profile, "Default");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, "Preferences");
    let preferences: Record<string, unknown> = {};
    try {
        const parsed: unknown = JSON.parse(await readFile(path, "utf8"));
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed))
            preferences = parsed as Record<string, unknown>;
    } catch {
        // A missing or unreadable file starts from Chrome's defaults.
    }
    const section = (name: string): Record<string, unknown> => {
        const value = preferences[name];
        const object =
            typeof value === "object" && value !== null && !Array.isArray(value)
                ? (value as Record<string, unknown>)
                : {};
        preferences[name] = object;
        return object;
    };
    preferences.credentials_enable_service = false;
    preferences.credentials_enable_autosignin = false;
    const profileSection = section("profile");
    profileSection.password_manager_enabled = false;
    profileSection.password_manager_leak_detection = false;
    profileSection.exit_type = "Normal";
    profileSection.exited_cleanly = true;
    const autofill = section("autofill");
    autofill.profile_enabled = false;
    autofill.credit_card_enabled = false;
    const temporary = `${path}.happy-${String(process.pid)}.tmp`;
    await writeFile(temporary, JSON.stringify(preferences), { mode: 0o600 });
    await rename(temporary, path);
}

/**
 * The process holding the profile, when one is running.
 *
 * Chrome keeps `SingletonLock` as a symlink to `<host>-<pid>`. A live process there is a Chrome
 * the person left open as a window — possibly from an earlier daemon — and starting another
 * Chrome on the profile would only hand the request to it.
 */
export async function browserProfileOwner(profile: string): Promise<number | undefined> {
    let target: string;
    try {
        target = await readlink(join(profile, "SingletonLock"));
    } catch {
        return undefined;
    }
    const pid = Number(/-(\d+)$/.exec(target)?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
    return isProcessAlive(pid) ? pid : undefined;
}

export function isProcessAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (error: unknown) {
        return (error as NodeJS.ErrnoException).code === "EPERM";
    }
}
