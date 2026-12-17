import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

// Ask Windows for the effective job policy from inside the restricted command. Check rights
// without switching desktops, installing hooks or interacting with the person's clipboard.
const probe = `using System;
using System.Runtime.InteropServices;
class CheckDesktop {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool QueryInformationJobObject(IntPtr job, int info, out uint flags, uint length, IntPtr written);
    [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern IntPtr OpenDesktopW(string name, uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")] static extern IntPtr GetThreadDesktop(uint id);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern bool GetUserObjectInformationW(IntPtr obj, int index, System.Text.StringBuilder value, uint bytes, out uint required);
    static int Main() {
        uint flags;
        if (!QueryInformationJobObject(IntPtr.Zero, 4, out flags, 4, IntPtr.Zero) || flags != 255)
            throw new Exception("Missing job UI restrictions: " + flags);
        const string name = "HappySandboxDesktop-2";
        var actual = new System.Text.StringBuilder(128);
        uint required;
        if (!GetUserObjectInformationW(GetThreadDesktop(GetCurrentThreadId()), 2, actual, 256, out required) || actual.ToString() != name)
            throw new Exception("Unexpected command desktop: " + actual);
        IntPtr handle = OpenDesktopW(name, 0, false, 1);
        if (handle == IntPtr.Zero) throw new Exception("Cannot open the sandbox desktop for reading");
        CloseDesktop(handle);
        // CREATEWINDOW, CREATEMENU, HOOKCONTROL, JOURNALRECORD, JOURNALPLAYBACK, SWITCHDESKTOP.
        foreach (uint right in new uint[] {2, 4, 8, 16, 32, 256}) {
            if (OpenDesktopW(name, 0, false, right) != IntPtr.Zero || Marshal.GetLastWin32Error() != 5)
                throw new Exception("Expected desktop access denied for right " + right);
        }
        Console.WriteLine("desktop restrictions enforced");
        return 0;
    }
}`;

if (process.platform !== "win32") throw new Error("Windows is required.");
const state = process.env.HAPPY_WINDOWS_SANDBOX_HOME;
assert.ok(state && isAbsolute(state));
const supervisor = fileURLToPath(
    new URL("../native/target/release/happy-agent-supervisor.exe", import.meta.url),
);
const cwd = await mkdtemp(join(tmpdir(), "happy-ui-"));
async function run(program, args) {
    // ConPTY sends Ctrl+C when the input pipe closes. Hold it through the probe's exit.
    const child = spawn(program, args, { cwd, windowsHide: true, timeout: 60000, stdio: "pipe" });
    let output = "";
    for (const stream of [child.stdout, child.stderr]) {
        stream.setEncoding("utf8");
        stream.on("data", (text) => {
            output += text;
        });
    }
    const [status] = await once(child, "close");
    assert.equal(status, 0, output);
    return output;
}
try {
    await writeFile(join(cwd, "probe.cs"), probe);
    await run(
        join(process.env.SystemRoot, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
        ["/nologo", "probe.cs"],
    );
    for (const online of [false, true]) {
        for (const tty of [false, true]) {
            const policy = { mode: "auto", network: { egress: online, localBinding: online } };
            const output = await run(supervisor, [
                "--no-provision",
                "--state-dir",
                state,
                "--cwd",
                cwd,
                "--policy",
                JSON.stringify(policy),
                ...(tty ? ["--tty"] : []),
                "--",
                join(cwd, "probe.exe"),
            ]);
            assert.match(output, /desktop restrictions enforced/);
        }
    }
    console.log(
        "Windows job and desktop restrictions verified for both accounts with pipes and ConPTY.",
    );
} finally {
    await rm(cwd, { recursive: true, force: true });
}
