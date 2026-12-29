# build scripts

The package's ordinary TypeScript build produces its published Node-compatible
JavaScript distribution and copies the repository's `docs/` into `dist/docs/` and its
native `skills/` into `dist/skills/`.
`build-binary.ts` takes that distribution and compiles
target-specific Bun executables. The binary compiler owns all platform asset
discovery and adapts third-party runtime-selected native packages at the bundle
boundary; product code remains runtime-neutral.

Standalone builds require Bun 1.4.3 or newer. Bun 1.4.2 crashes a `--bytecode`
executable when a debugger client connects after `inspector.open()`, which the
`/v0/debug/inspector` endpoint does on a live daemon. Bun 1.4.0 can abort inside
JavaScriptCore while resuming optimized async functions after caught exceptions.
`test:bun:runtime` exercises this failure in a child process using the release
runtime, since the ordinary Node tests cannot detect it. Every platform build
runs this regression before compiling the executable. The daemon runs with
Bun's default JavaScript JIT tiers enabled.

```text
sources/ ----> tsc ------> dist/cli.js (Node or Bun)
docs/ ----> copy-docs ---> dist/docs/
skills/ --> copy-docs ---> dist/skills/
                              |
                              +--> build-binary.ts --> dist/bin/happy-agent-<target>
```

From the repository root, `pnpm build:bun` compiles the current platform after
building JavaScript. The compiler supports macOS and Linux arm64/x64 plus Windows
x64; `--all` selects all five targets and requires their native assets to be
available. Every target requires its patched libSQL binding built on the matching
host with `pnpm --filter @slopus/happy-agent build:native:libsql`; see
[`../native/libsql/README.md`](../native/libsql/README.md). Other Windows native
assets must also be built on Windows first, as described below.
Bun 1.4.4 is pinned by `mise.toml` and invoked at that exact version through
`pnpm dlx`. Output names are `dist/bin/happy-agent-<platform>-<arch>`; Windows adds
`.exe`. Windows helpers are embedded only in the Windows executable.

Parcel Watcher 2.6.0 carries an exact-version pnpm patch that releases callback references on
their owning JavaScript thread. `pnpm install` builds the patched native source using the pinned
`node-gyp` 12.4.0 tool, Python, and the host C/C++ compiler. The pinned builder supports Visual
Studio 2026. Both source execution and the standalone compiler select
`@parcel/watcher/build/<platform>-<arch>/watcher.node`; neither may fall back to an
upstream prebuild. After installing with scripts disabled, run
`pnpm --filter @slopus/happy-agent-modules rebuild @parcel/watcher`.
Each release target runs `test:native:watcher` under Node and Bun before bundling. The compiled
binary smoke compares the extracted watcher with that verified build. The macOS `fs.watch`
incident workaround has been removed; Windows retains its established watcher behavior.
The native fix is submitted upstream as [Parcel Watcher #267](https://github.com/parcel-bundler/watcher/pull/267).

### Where the binary's programs live

Helper programs and native libraries (Claude Code, Tailcat, the supervisor, the menu bar app, the
Python worker, libSQL, ffi-rs, fff, the Parcel watcher and the just-bash workers) are embedded and
unpacked on first use into `<happy home>/dist/assets/<name>-<hash>/`, beside the versions Happy
Desktop installs in `dist/version/`. The Happy home is `~/.happy`, or `HAPPY_HOME_DIR`. They used
to go to `$TMPDIR`, which other programs empty while the agent runs. Folders are content-addressed,
owned by the user with mode 0700 (a protected access list on Windows), and unpacked again if they
are deleted while the daemon runs.

Each daemon start records the groups its binary uses in
`dist/in-use/<hash of the binary path>.json` and removes what no installed binary claims and
nothing used in the last day. A claim is dropped once its binary is deleted or replaced.

Every standalone target embeds Bun's `--smol` runtime flag, so each launch uses
more frequent garbage collection to reduce JavaScript heap growth at a potential
performance cost. This is not a hard memory limit and does not constrain native
allocations or separate helper processes. The Node-compatible distribution is
unchanged.

Each target embeds a checked-in Tailcat v0.7.0-happy.3 executable after verifying its pinned
SHA-256. All five are built reproducibly from Happy's patched fork,
[slopus/tailcat](https://github.com/slopus/tailcat), at tag `v0.7.0-happy.3`; the patches and build
command are recorded in `../assets/tailcat/README.md`. A normal Happy Agent
build neither downloads nor compiles Tailcat. The Tailcat executable and BSD-3-Clause license are
materialized together only when Tailcat exposure is enabled.

macOS release jobs use the same Apple credentials as Happy Desktop. They Developer ID-sign the
selected Tailcat executable before embedding it, sign Happy Agent with the shared hardened-runtime
entitlements, and require Apple to accept a notarization payload containing both exact signed
executables. Standalone executables cannot carry stapled tickets, so Gatekeeper retrieves their
notarization tickets online.

The manual GitHub release workflow supplies `HAPPY_AGENT_RELEASE_VERSION`; local builds omit it
and use the package manifest version. The override changes only the version embedded in the
compiled executable, leaving the Node-compatible package manifest untouched.

The executable selects Bun-native sockets, WebSockets, PTYs, and image processing. The ordinary
package remains Node-compatible and keeps the established Node HTTP, `ws`, `node-pty`, and Sharp
implementations. Binary compilation replaces those runtime selectors, so their native libraries
are not embedded in the executable.

Every release target runs `smoke-binary-transports.mjs` against the compiled executable. The
smoke proves Bun image normalization and ThumbHash, embedded file indexing, a Bun PTY command,
Monty Python, live terminal input/output over the binary protocol, and HTTP through a real
workspace `CONNECT` tunnel. These boundaries must be tested in the executable itself because the
normal API gym runs the same source under Node rather than Bun.

The transport smoke also checks multiple successful and rejected HTTP requests on one connection,
SSE cancellation, and a local terminal WebSocket upgrade after an ordinary HTTP request. Use
`--keepalive-only` for the focused HTTP/SSE check. To test the built JavaScript with the pinned Bun
runtime before compiling an executable, pass the Bun executable as the first argument and add
`--bun-source`; this exercises runtime behavior but does not replace release-binary verification.

Run `node scripts/smoke-bun-http.mjs <bun-executable>` for the TCP HTTP half. It starts an isolated
team-mode daemon, verifies generated test-signed WorkOS tokens against a fixture public key, and
checks the same successful/rejected requests on one connection, authenticated SSE cancellation,
terminal input/output and reattachment, invalid-token rejection, and authenticated workspace
HTTP keep-alive and nested CONNECT tunnels.
No real WorkOS account or external WorkOS request is used.

## Native Windows 11 x64

The standalone binary uses Bun FFI and the system Windows DLLs to set directory
permissions before loading any embedded library. `ensureWindowsPrivateDirectory.ts`
checks existing executable caches without repairing them. The Windows build adapter
also uses this helper to restrict private daemon state in place of the compute SDK's
PowerShell implementation. `test:bun:runtime` exercises both policies on Windows.

All platforms build the pinned Python worker before Monty Code Mode tests or
standalone compilation:

```sh
pnpm --filter @slopus/happy-agent build:native:monty
pnpm --filter @slopus/happy-agent test:native:monty
```

The [native worker README](../native/monty/README.md) describes IPC ownership cleanup on macOS and
Linux, the unchanged execution limits, and source-mode artifact resolution. The release and API
verification workflows build and verify this worker once per host and cache identical native inputs.

The Windows standalone artifact includes the Bun runtime, Happy's supervisor,
matching sandbox runner and setup helper, native database binding, Python worker,
and provider assets. These files are embedded in one `happy-agent-win32-x64.exe`
and materialized into the owner-controlled, content-addressed `dist\assets` folder of the Happy
home when used.
The end user does not install Bun, Rust, a compiler, or Codex's app server to run
Happy Agent. Project-specific tools such as Git and Node.js remain requirements
of the projects that use them. Bundled provider executables still require valid
provider credentials; including an executable does not sign the user in.

For a source build, install Node.js 22.19 or newer, pnpm 10.28.1, Git for Windows,
the `1.95.0-x86_64-pc-windows-gnu` Rust toolchain, GNU GCC/G++, GNU `cp`, CMake,
`mingw32-make`, and `tar`. Their executables must be on PATH. Git for Windows
provides `cp.exe` in `usr/bin`; PowerShell's `cp` alias is insufficient for
native build subprocesses. These are developer/build-machine requirements.
The native source revisions, lockfiles, checksums and patches are tracked in
`../native/libsql`, `../native/monty`, `../native/fff`, and
`../../happy-agent-supervisor/native/windows`.

Run from the repository root in PowerShell:

```powershell
pnpm install --frozen-lockfile
pnpm --filter @slopus/happy-agent-supervisor build:native:windows
pnpm --filter @slopus/happy-agent build:native:monty
pnpm --filter @slopus/happy-agent build:native:fff
pnpm --filter @slopus/happy-agent build:native:libsql
pnpm build
$env:HAPPY_AGENT_RELEASE_VERSION = "0.4.48-local.windows"
pnpm --filter @slopus/happy-agent build:bun
& .\packages\happy-agent\dist\bin\happy-agent-win32-x64.exe --version
```

Use a distinct version for each artifact selected by Desktop. The repository
manifest is `0.0.0`; omitting the build version can therefore trigger Desktop's
minimum-version warning. Building does not install the artifact into Desktop or
publish it. Desktop's normal installer downloads a versioned archive, checks its
digest, extracts the executable, selects it, and starts the agent.

To run a separate local daemon without selecting it for Desktop:

```powershell
$env:HAPPY_HOME_DIR = Join-Path $PWD ".local\windows-agent\.happy"
& .\packages\happy-agent\dist\bin\happy-agent-win32-x64.exe start
& .\packages\happy-agent\dist\bin\happy-agent-win32-x64.exe status
# Stop this same isolated daemon when finished.
& .\packages\happy-agent\dist\bin\happy-agent-win32-x64.exe stop
```

First restricted execution needs Happy's native sandbox provisioning. You can
inspect it with `happy-agent sandbox status` and initialize it explicitly with
`happy-agent sandbox setup`. Windows may request UAC for Happy's setup helper to
create HappySandboxOffline, HappySandboxOnline and HappySandboxUsers and apply
Happy-scoped ACL/network rules. A failed or cancelled attempt is retained; repeated
commands do not retry UAC. After addressing the reported error,
`happy-agent sandbox setup --retry` deliberately permits one more attempt.

Desktop launchers use `sandbox status --json` before starting their managed daemon
and `sandbox setup [--retry] --json` only for a user-requested setup action. Both
print one JSON line and exit 0 for a complete result. Status has `status`
(`ready` or `required`), `setupVersion`, and optional `previousAttempt`
(`cancelled` or `failed`). Setup has `status` (`ready`, `cancelled` or `failed`)
and `setupVersion`. Windows cancellation error 1223 is reported as `cancelled`;
pending/interrupted records report `previousAttempt: "failed"`. Native helper
launch or protocol failures use version 0 and `required`/`failed`. Other platforms
report `ready` with version 0. See the package README for the full CLI contract.

The default sandbox state is `.happy/windows-sandbox` under the actual Windows
profile resolved by native code, independent of `HAPPY_HOME_DIR`, `HOME` and
`USERPROFILE`. Isolated daemon homes still share that provisioning. An absolute
`HAPPY_WINDOWS_SANDBOX_HOME` may explicitly select an existing development state;
do not use a fresh provisioning root for each project or test. The global Happy
sandbox accounts cannot safely carry separate per-root credentials.
`HAPPY_WINDOWS_SANDBOX_NO_PROVISION=1` blocks every provisioning path, including
explicit setup, while permitting read-only status and an already prepared sandbox.
Native tests set that guard so an unattended suite cannot open UAC.
Model commands run under restricted, non-administrator identities. An Auto
approval for one exceptional invocation runs that invocation with the signed-in
user's ordinary access; subsequent commands return to the sandbox. It does not
grant the model administrator access.

Automatic first setup is allowed only for the canonical Windows state when no Happy
sandbox accounts exist. An explicit missing development state requires deliberate
`sandbox setup`. After setup returns cancellation or failure, `--retry` may retry it
directly. If a helper is still pending or its outcome is unknown in the current boot,
finish the existing Windows prompt or restart Windows before retrying; a retry never
overlaps that helper.

Sandbox status checks the setup version, saved identities and enabled accounts.
A restricted command verifies that those credentials can actually log on and execute.
Explicit development state overrides still refer to the same global Happy accounts;
they are not independent sandbox installations.

### Windows policy scope

Happy uses the pinned Codex Windows sandbox crate with Happy-specific helper
names, state and OS identities. The launch path is Happy Agent -> supervisor ->
Happy runner -> restricted command. There is no additional custom command-broker
service or bundled Codex server.

The initial Windows boundary follows that implementation rather than promising
identical macOS/Linux policy capabilities. Workspace writes, protected paths,
offline execution, interactive commands and process cleanup are supported.
Protected paths may have Windows-only protected placeholders. Arbitrary independent
read-denial policies for simultaneous commands are not supported by the shared
account/group ACL design. Destination allowlists, proxy enforcement and independent
outbound-versus-listener restrictions are outside this Windows scope; unsupported
policies must fail explicitly. WSL support and Claude-specific onboarding validation
are deferred. This does not change the macOS/Linux implementations.

### Native verification

The native verification commands require Bun 1.4 or newer on PATH alongside Node.
Database verification uses private copies of the client and built binding on
every supported host, without changing the development dependency installation:

```powershell
pnpm --filter @slopus/happy-agent build:native:libsql
pnpm --filter @slopus/happy-agent test:native:libsql
pnpm --filter @slopus/happy-agent test:native:monty
pnpm --filter @slopus/happy-agent test:native:fff
pnpm --filter @slopus/happy-agent test:native:transport
# Provision once using sandbox setup before running native checks.
$env:HAPPY_WINDOWS_SANDBOX_NO_PROVISION = "1"
pnpm --filter @slopus/happy-agent-supervisor test:native:windows
```

The canonical sandbox state is reused even with a different Happy home. If local
development already uses an explicit provisioned state, retain that same absolute
`HAPPY_WINDOWS_SANDBOX_HOME` for setup, runtime and verification. Native checks
fail early when provisioning is incomplete. This shares provisioning only; gyms
still own isolated workspaces, databases and IPC endpoints. Passing these checks
does not claim the exhaustive API suite passed on Windows.

The current public release workflow still publishes the four macOS/Linux targets.
Windows CI build integration, Authenticode signing and public publishing are
separate release work. Local builds are unsigned; do not describe them as a signed
Windows release. Sign matching native helpers before embedding them when preparing
a future signed artifact.
