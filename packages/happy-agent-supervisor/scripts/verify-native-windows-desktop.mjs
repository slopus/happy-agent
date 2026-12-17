import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

// Every desktop ever created in WinSta0 leaves state in dwm.exe until dwm restarts, so a desktop
// per sandboxed command made window dragging lag after a few thousand commands. Commands now share
// one desktop that a detached keeper holds for the sign-in session. This proves that: one shared
// desktop for both sandbox accounts, a single keeper that comes back after it is killed, commands
// that still finish promptly, and dwm.exe that stops growing per command.

if (process.platform !== "win32") throw new Error("Native Windows verification requires Windows.");
const state = process.env.HAPPY_WINDOWS_SANDBOX_HOME;
if (!state || !isAbsolute(state))
    throw new Error("Select an already provisioned Happy sandbox state.");
const supervisor =
    process.env.HAPPY_WINDOWS_SUPERVISOR ??
    fileURLToPath(new URL("../native/target/release/happy-agent-supervisor.exe", import.meta.url));
const SHARED_DESKTOP = process.env.HAPPY_EXPECTED_SANDBOX_DESKTOP ?? "HappySandboxDesktop-1";
const commands = Number(process.env.HAPPY_DESKTOP_COMMANDS ?? 60);

function powershell(command) {
    // A PowerShell 7 parent can inject incompatible modules into Windows PowerShell.
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (key.toLowerCase() === "psmodulepath") delete env[key];
    const result = spawnSync(
        "powershell.exe",
        [
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(command, "utf16le").toString("base64"),
        ],
        { windowsHide: true, encoding: "utf8", timeout: 120_000, env },
    );
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
}

const enumerate = `Add-Type -TypeDefinition @'
using System; using System.Collections.Generic; using System.Runtime.InteropServices;
public static class Desktops {
    [UnmanagedFunctionPointer(CallingConvention.Winapi, CharSet = CharSet.Unicode)]
    delegate bool Callback(string name, IntPtr parameter);
    [DllImport("user32.dll")] static extern IntPtr GetProcessWindowStation();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDesktopsW(IntPtr station, Callback callback, IntPtr parameter);
    public static string[] List() {
        var names = new List<string>();
        EnumDesktopsW(GetProcessWindowStation(), (name, parameter) => { names.Add(name); return true; }, IntPtr.Zero);
        return names.ToArray();
    }
}
'@`;

/** Happy desktops in WinSta0, dwm.exe's size, and the running keepers. */
function sample() {
    return JSON.parse(
        powershell(
            `${enumerate}
            $dwm = Get-Process dwm | Select-Object -First 1
            $keepers = @(Get-Process | Where-Object { $_.Path -like '*\\happy-desktop-keeper-*' })
            @{
                desktops = @([Desktops]::List() | Where-Object { $_ -like 'HappySandboxDesktop-*' })
                dwmHandles = $dwm.HandleCount
                dwmPrivateMB = [math]::Round($dwm.PrivateMemorySize64 / 1MB, 1)
                keepers = @($keepers | ForEach-Object { $_.Id })
            } | ConvertTo-Json -Compress`,
        ),
    );
}

const cwd = await mkdtemp(join(tmpdir(), "happy-desktop-"));
const policy = (online) => ({
    mode: "read_only",
    network: { egress: online, localBinding: online },
});
const argumentsFor = (online, command) => [
    "--no-provision",
    "--state-dir",
    state,
    "--cwd",
    cwd,
    "--policy",
    JSON.stringify(policy(online)),
    "--",
    "C:\\Windows\\System32\\cmd.exe",
    "/d",
    "/c",
    command,
];

function sandboxed(online = false, command = "echo ran") {
    const started = Date.now();
    const result = spawnSync(supervisor, argumentsFor(online, command), {
        cwd,
        windowsHide: true,
        encoding: "utf8",
        timeout: 60_000,
        stdio: ["ignore", "pipe", "pipe"],
    });
    assert.equal(
        result.status,
        0,
        JSON.stringify({
            status: result.status,
            stderr: result.stderr,
            error: result.error?.message,
        }),
    );
    assert.equal(result.stdout.trim(), "ran");
    return Date.now() - started;
}

function sandboxedInBackground(online, command) {
    return new Promise((resolve, reject) => {
        const child = spawn(supervisor, argumentsFor(online, command), {
            cwd,
            windowsHide: true,
            stdio: "ignore",
        });
        child.on("error", reject);
        child.on("exit", (code) =>
            code === 0 ? resolve() : reject(new Error(`Sandboxed command exited ${code}`)),
        );
    });
}

async function fallbackNotes() {
    const logs = join(state, ".sandbox");
    const notes = [];
    for (const name of await readdir(logs).catch(() => []))
        if (name.endsWith(".log"))
            for (const line of (await readFile(join(logs, name), "utf8")).split("\n"))
                if (
                    line.includes("shared desktop unavailable") ||
                    line.includes("desktop keeper unavailable")
                )
                    notes.push(line.trim());
    return notes;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
    const before = sample();
    console.log(JSON.stringify({ phase: "before", ...before }));
    assert.deepEqual(before.keepers, [], "A keeper was already running before the first command");

    // The first command starts the keeper. A keeper holding the supervisor's stdout open would
    // leave this waiting for the 60 second timeout instead.
    const firstMs = sandboxed();
    const started = sample();
    console.log(JSON.stringify({ phase: "first-command", firstMs, ...started }));
    assert.ok(firstMs < 30_000, `The first command took ${firstMs} ms`);
    assert.equal(started.keepers.length, 1, "Exactly one keeper holds the desktop");
    assert.deepEqual(started.desktops, [SHARED_DESKTOP]);

    // Commands with idle gaps between them: without a keeper each would recreate the desktop.
    let slowest = 0;
    for (let index = 0; index < commands; index++) {
        slowest = Math.max(slowest, sandboxed());
        await sleep(200);
    }
    // Both sandbox accounts reach the one desktop, and concurrent commands share it.
    sandboxed(true);
    const running = sandboxedInBackground(false, "ping -n 3 127.0.0.1 >nul");
    await sleep(1_000);
    const during = sample();
    await Promise.all([
        running,
        ...Array.from({ length: 8 }, (_, index) =>
            sandboxedInBackground(index % 2 === 1, "exit 0"),
        ),
    ]);
    await sleep(5_000);
    const after = sample();
    console.log(
        JSON.stringify({ phase: "after", commands: commands + 10, slowest, during, ...after }),
    );
    assert.deepEqual(during.desktops, [SHARED_DESKTOP], "A command ran on a desktop of its own");
    assert.deepEqual(after.desktops, [SHARED_DESKTOP]);
    assert.deepEqual(after.keepers, started.keepers, "The keeper was replaced or duplicated");
    // A Windows 10 family dwm.exe gains two handles for every desktop ever created; on Windows 11
    // the count stays flat either way, so this only bites there and the report shows the memory.
    const growth = after.dwmHandles - started.dwmHandles;
    assert.ok(growth < commands / 4, `dwm.exe gained ${growth} handles over ${commands} commands`);

    // A killed keeper is replaced by the next command, which recreates the desktop once.
    powershell(`Stop-Process -Id ${after.keepers[0]} -Force`);
    await sleep(1_000);
    assert.deepEqual(sample().desktops, [], "The desktop outlived its keeper");
    sandboxed();
    const restarted = sample();
    console.log(JSON.stringify({ phase: "keeper-restarted", ...restarted }));
    assert.equal(restarted.keepers.length, 1);
    assert.notDeepEqual(restarted.keepers, after.keepers);
    assert.deepEqual(restarted.desktops, [SHARED_DESKTOP]);

    const notes = await fallbackNotes();
    assert.deepEqual(notes, [], "A command fell back to a desktop of its own");
} finally {
    await rm(cwd, { recursive: true, force: true });
}
