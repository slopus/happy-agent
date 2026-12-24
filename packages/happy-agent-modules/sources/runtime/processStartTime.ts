import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

import { execFileHidden } from "../utils/hiddenChildProcess.js";

const execFileAsync = promisify(execFileHidden);
/** Linux reports process start times to userspace in these units on every supported platform. */
const LINUX_TICKS_PER_SECOND = 100;

/**
 * When a running process started, in milliseconds since the epoch, to about a second.
 *
 * Undefined when the system will not say, including when the process is gone, so a caller never
 * mistakes an unanswered question for an answer.
 */
export async function processStartTime(pid: number): Promise<number | undefined> {
    try {
        if (process.platform === "linux") return await linuxStartTime(pid);
        if (process.platform === "win32") return await windowsStartTime(pid);
        return await posixStartTime(pid);
    } catch {
        return undefined;
    }
}

async function linuxStartTime(pid: number): Promise<number | undefined> {
    const [processStat, systemStat] = await Promise.all([
        readFile(`/proc/${String(pid)}/stat`, "utf8"),
        readFile("/proc/stat", "utf8"),
    ]);
    // Field 22 is the start tick since boot; the command in field 2 can contain spaces or ')'.
    const ticks = processStat.slice(processStat.lastIndexOf(")") + 2).split(" ")[19];
    const boot = /^btime (\d+)$/mu.exec(systemStat)?.[1];
    if (boot === undefined || ticks === undefined || !/^\d+$/u.test(ticks)) return undefined;
    return (Number(boot) + Number(ticks) / LINUX_TICKS_PER_SECOND) * 1_000;
}

async function posixStartTime(pid: number): Promise<number | undefined> {
    const { stdout } = await execFileAsync("/bin/ps", ["-p", String(pid), "-o", "lstart="], {
        env: { ...process.env, LC_ALL: "C", TZ: "UTC" },
        maxBuffer: 16_384,
        timeout: 5_000,
    });
    return parseTime(`${stdout.trim()} UTC`);
}

async function windowsStartTime(pid: number): Promise<number | undefined> {
    // CIM answers for processes of other accounts, where Get-Process refuses the start time.
    const script =
        `$p = Get-CimInstance Win32_Process -Filter 'ProcessId=${String(pid)}' -Property CreationDate; ` +
        "if ($null -ne $p.CreationDate) { $p.CreationDate.ToUniversalTime().ToString('o') }";
    const { stdout } = await execFileAsync(
        "powershell.exe",
        ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", script],
        { maxBuffer: 16_384, timeout: 15_000 },
    );
    return parseTime(stdout.trim());
}

function parseTime(value: string): number | undefined {
    const time = Date.parse(value);
    return Number.isNaN(time) ? undefined : time;
}
