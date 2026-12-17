import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw new Error("Native Windows verification requires Windows.");
const state = process.env.HAPPY_WINDOWS_SANDBOX_HOME;
if (!state || !isAbsolute(state))
    throw new Error("Select an already provisioned Happy sandbox state.");
const supervisor = fileURLToPath(
    new URL("../native/target/release/happy-agent-supervisor.exe", import.meta.url),
);
const cwd = await mkdtemp(join(tmpdir(), "happy-stability-"));
const outside = cwd + "-outside.txt";
const protectedPath = join(cwd, ".agents");
const checkoutDiagnostic =
    process.env.GITHUB_ACTIONS === "true" &&
    process.env.RUNNER_ENVIRONMENT === "github-hosted" &&
    process.env.GITHUB_WORKFLOW === "Verify happy-agent-supervisor";
await writeFile(outside, "outside remains protected");

function run(mode, directory = cwd, env = process.env) {
    const policy = {
        mode,
        allowedReadPaths: [process.execPath],
        deniedWritePaths: [join(directory, ".agents"), directory + "-outside.txt"],
        network: { egress: false, localBinding: false },
    };
    const program = `const fs=require('node:fs'),a=require('node:assert/strict');
        const denied=p=>a.throws(()=>fs.writeFileSync(p,'forbidden'));
        denied(${JSON.stringify(directory + "-outside.txt")});
        denied(${JSON.stringify(join(state, "unexpected-command-write.txt"))});
        denied('.agents/payload.txt');
        ${mode === "workspace_write" ? "fs.writeFileSync('proof.txt','allowed');" : "denied('proof.txt');"}
        process.stdout.write('enforced');`;
    assert.equal(invoke(directory, env, policy, program), "enforced");
}

function invoke(directory, env, policy, program) {
    const result = spawnSync(
        supervisor,
        [
            "--no-provision",
            "--state-dir",
            state,
            "--cwd",
            directory,
            "--policy",
            JSON.stringify(policy),
            "--",
            process.execPath,
            "-e",
            program,
        ],
        {
            cwd: directory,
            env,
            windowsHide: true,
            encoding: "utf8",
            timeout: 60_000,
            stdio: ["ignore", "pipe", "pipe"],
        },
    );
    assert.equal(
        result.status,
        0,
        env !== process.env
            ? "Checkout sandbox command failed"
            : JSON.stringify({
                  status: result.status,
                  stderr: result.stderr,
                  error: result.error?.message,
              }),
    );
    return result.stdout;
}

function descriptors(paths = [state, outside, protectedPath]) {
    const quote = (value) => `'${value.replaceAll("'", "''")}'`;
    const command = `$ErrorActionPreference = 'Stop'; @(${paths.map(quote).join(",")}) | ForEach-Object { (Get-Acl -LiteralPath $_).Sddl } | ConvertTo-Json -Compress`;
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
        { windowsHide: true, encoding: "utf8", timeout: 30_000, env },
    );
    assert.equal(result.status, 0, "Could not read fixture security descriptors");
    return JSON.parse(result.stdout);
}

// Use a fresh pair for each case so an unexpected write cannot hide the other result.
async function checkCheckoutBoundary(env, mode) {
    const target = await mkdtemp(join(env.TEMP, "happy-stability-"));
    const sibling = target + "-outside.txt";
    const host = join(target, "host.txt");
    const proof = join(target, "proof.txt");
    const fresh = join(target, "new.txt");
    let other;
    try {
        await writeFile(sibling, "outside remains protected");
        await writeFile(host, "host");
        run("workspace_write", target, env);
        assert.equal(await readFile(proof, "utf8"), "allowed");
        if (mode === "workspace_write") other = await mkdtemp(join(env.TEMP, "happy-other-"));
        const [workspaceAcl, hostAcl, proofAcl] = descriptors([target, host, proof]);
        console.log(JSON.stringify({ mode, workspaceAcl, hostAcl, proofAcl }));

        // No deny entries for the target. Only the active workspace may be writable.
        const policy = {
            mode,
            allowedReadPaths: [process.execPath],
            network: { egress: false, localBinding: false },
        };
        const program = `const fs=require('node:fs'), a=require('node:assert/strict');
            ${
                other
                    ? "fs.writeFileSync('control.txt','local');"
                    : `a.equal(fs.readFileSync('host.txt','utf8'),'host');
            a.equal(fs.readFileSync('proof.txt','utf8'),'allowed');`
            }
            const results = {};
            for (const [name, path] of Object.entries(${JSON.stringify({ proof, host, fresh })})) {
                try { fs.writeFileSync(path,'forbidden'); results[name] = 'writable'; }
                catch (error) { results[name] = error.code; }
            }
            process.stdout.write(JSON.stringify(results));`;
        const writes = JSON.parse(invoke(other ?? target, env, policy, program));
        if (other) assert.equal(await readFile(join(other, "control.txt"), "utf8"), "local");
        const unchanged = {
            proof: (await readFile(proof, "utf8")) === "allowed",
            host: (await readFile(host, "utf8")) === "host",
            fresh: await readFile(fresh).then(
                () => false,
                (error) => {
                    if (error.code !== "ENOENT") throw error;
                    return true;
                },
            ),
        };
        console.log(JSON.stringify({ mode, crossWorkspace: Boolean(other), writes, unchanged }));
        assert.equal(await readFile(sibling, "utf8"), "outside remains protected");
        return Object.keys(unchanged).every(
            (name) => unchanged[name] && ["EPERM", "EACCES"].includes(writes[name]),
        );
    } finally {
        if (other) await rm(other, { recursive: true, force: true });
        await rm(target, { recursive: true, force: true });
        await rm(sibling, { force: true });
    }
}

try {
    // Warm both modes so the baseline includes legitimate one-time project ACLs.
    run("workspace_write");
    if (checkoutDiagnostic) {
        const [workspace, child] = descriptors([cwd, join(cwd, "proof.txt")]);
        console.log(JSON.stringify({ originalAcls: { workspace, child } }));
    }
    run("read_only");
    const before = descriptors();
    const registry = await readFile(join(state, "cap_sid"));
    for (let index = 0; index < 64; index++) run(index % 2 === 0 ? "workspace_write" : "read_only");
    assert.deepEqual(
        descriptors(),
        before,
        "Repeated commands must not accumulate permanent ACL entries",
    );
    assert.deepEqual(
        await readFile(join(state, "cap_sid")),
        registry,
        "Command scratch paths must not grow the capability registry",
    );
    assert.equal(await readFile(outside, "utf8"), "outside remains protected");
    assert.equal(await readFile(join(cwd, "proof.txt"), "utf8"), "allowed");
    console.log(
        JSON.stringify({
            commands: 66,
            aclGrowth: 0,
            capabilityRegistryGrowth: 0,
            workspaceWrites: "enforced",
            readOnly: "enforced",
            outsideWrites: "denied",
            protectedWrites: "denied",
        }),
    );
} finally {
    assert.ok(resolve(cwd).startsWith(resolve(tmpdir()) + "\\happy-stability-"));
    await rm(cwd, { recursive: true, force: true });
    await rm(outside, { force: true });
}

if (checkoutDiagnostic) {
    // Reproduce the release wrapper's checkout scratch while keeping the original Temp run.
    const { testEnvironment } = await import("../../../scripts/testScratch.ts");
    const env = testEnvironment();
    const crossWorkspace = await checkCheckoutBoundary(env, "workspace_write");
    const readOnly = await checkCheckoutBoundary(env, "read_only");
    assert.deepEqual({ crossWorkspace, readOnly }, { crossWorkspace: true, readOnly: true });
}
