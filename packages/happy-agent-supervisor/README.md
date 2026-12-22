# Happy Agent Supervisor

`@slopus/happy-agent-supervisor` is the small trusted native boundary used to
launch agent workloads without an intermediary shell. You hand it a policy and
an argument vector; it applies the operating system's own isolation and then
`execve`s your command inside it.

```text
caller
  │ policy JSON argument or trusted file
  │ argv after --
  ▼
supervisor
  ├─ Linux: user + mount + PID namespaces, private procfs, mount policy,
  │          seccomp, zero capabilities, no_new_privs
  └─ macOS: in-process Seatbelt profile
  ▼
execve(target, argv, inherited environment)
```

The package is two things in one npm name: a native executable per platform,
and a small TypeScript API that validates a policy and tells you where the
matching executable lives.

## Where it runs

| Platform   | Architecture | Rust target                  | Enforcement                                             |
| ---------- | ------------ | ---------------------------- | ------------------------------------------------------- |
| macOS      | arm64        | `aarch64-apple-darwin`       | Seatbelt profile installed in-process                   |
| macOS      | x64          | `x86_64-apple-darwin`        | Seatbelt profile installed in-process                   |
| Linux      | arm64        | `aarch64-unknown-linux-musl` | namespaces, mount policy, seccomp, capability removal   |
| Linux      | x64          | `x86_64-unknown-linux-musl`  | namespaces, mount policy, seccomp, capability removal   |
| Windows 11 | x64          | `x86_64-pc-windows-gnu`      | Codex restricted tokens, Happy accounts, ACLs, firewall |

The Linux binaries are static musl builds, so they run on any distribution and
can be mounted read-only into a container that has no toolchain of its own.
The Windows 11 x64 adapter builds a pinned Codex native sandbox
with separate Happy OS identities; see `native/windows/source.json` and the license notices there.
Run `pnpm build:native:windows` with the specified Rust toolchain installed. Set
`HAPPY_CODEX_SOURCE_DIR` to reuse a checkout of the exact pinned commit. Building does not
provision the sandbox. First execution requires one-time native setup; host allowlist proxy
and independent listener policies currently fail closed until their Windows implementation
is complete. The matching Windows supervisor and helpers are published starting with `0.0.9`.

The Windows adapter accepts `--setup-status --json` for read-only readiness and
`--setup [--retry] --json` for explicit provisioning. Status emits one JSON line
with `status` (`ready` or `required`), `setupVersion`, and optional `previousAttempt`
(`cancelled` or `failed`) from the canonical per-user attempt record. Pending or
interrupted attempts report `failed`. Setup emits `ready`, `cancelled`, or `failed`
with `setupVersion`; typed Windows cancellation error 1223 is distinct from other
failures. Native setup failures still exit 125, including JSON mode. The public
`happy-agent sandbox ... --json` CLI normalizes a complete result to exit 0.

`HAPPY_WINDOWS_SANDBOX_NO_PROVISION=1` or `--no-provision` prevents setup before any
elevation is attempted. An already ready sandbox remains usable. A command needing
setup fails closed with exit 125 and a stderr JSON error with code
`windows_sandbox_setup_required`, followed by no workload execution. Explicit setup
also respects the environment guard. It must be removed only from the separately
launched, user-requested setup process.

Sandboxed commands share a private desktop, `WinSta0\HappySandboxDesktop-2`, held by a detached
keeper for the sign-in session. Creating a desktop per command leaves state in `dwm.exe` until
sign-out. If the keeper cannot provide the private desktop, the command fails before launch.
The sandbox accounts cannot switch desktops, create windows or menus, or install desktop hooks.
Each command and its children also run in a Windows job that restricts UI handles, clipboard,
display and system settings. In Auto, an operation needing the interactive desktop must explicitly
request host access and pass review. A sandbox failure never grants that access.

Windows retains Codex's native restricted-token model. A folder granting write access to
`Everyone` can satisfy that token's write check even outside the selected writable roots.
This release does not include Codex TUI's additional world-writable-folder audit; use normal
per-user project directories. Broader filesystem hardening is deferred.

Every sandboxed command runs as one of two shared sandbox accounts, and Windows gives a
file's creator full control of it. A sandboxed command can therefore modify any file an earlier
sandboxed command created, in Read only mode and in another Happy workspace too. Files the
user created stay protected. This is a known, accepted limitation of the Windows sandbox.

## Install

```sh
npm install @slopus/happy-agent-supervisor
pnpm add @slopus/happy-agent-supervisor
```

Nothing is downloaded by a post-install script. The native binaries ship as
ordinary npm packages, and the root package names them as optional dependencies
guarded by `os` and `cpu`, so your package manager installs exactly the one that
matches the machine and silently skips the other three.

The binaries are published as versions of the same npm name, one per target:

| Optional dependency                           | Resolves to                                             |
| --------------------------------------------- | ------------------------------------------------------- |
| `@slopus/happy-agent-supervisor-darwin-arm64` | `@slopus/happy-agent-supervisor@<version>-darwin-arm64` |
| `@slopus/happy-agent-supervisor-darwin-x64`   | `@slopus/happy-agent-supervisor@<version>-darwin-x64`   |
| `@slopus/happy-agent-supervisor-linux-arm64`  | `@slopus/happy-agent-supervisor@<version>-linux-arm64`  |
| `@slopus/happy-agent-supervisor-linux-x64`    | `@slopus/happy-agent-supervisor@<version>-linux-x64`    |

Each of those packages contains one executable at
`vendor/<rust-target>/bin/happy-agent-supervisor` plus a `SHA256SUMS` file for it.

### Getting a binary for another platform

Two cases need a binary that does not match the host: building a Linux image on
a Mac, and shipping a container that carries the supervisor. Install the target
package explicitly and read its path from your build script:

```sh
# The binary you want to copy into a linux/amd64 image.
npm install --no-save @slopus/happy-agent-supervisor@0.0.3-linux-x64
```

Or ask your package manager for every variant at once, which is what a release
pipeline usually wants:

```sh
npm install --force \
  @slopus/happy-agent-supervisor@0.0.3-linux-x64 \
  @slopus/happy-agent-supervisor@0.0.3-linux-arm64
```

Then point the container at it:

```ts
import { resolveLinuxSupervisorBinary } from "@slopus/happy-agent-supervisor";

// Accepts OCI, Node.js, and Rust spellings: amd64 | x64 | x86_64 | arm64 | aarch64.
const hostPath = resolveLinuxSupervisorBinary("amd64");
// docker run -v ${hostPath}:/usr/local/bin/happy-agent-supervisor:ro ...
```

## Using the TypeScript API

```ts
import { spawn } from "node:child_process";
import { parseSupervisorPolicy, resolveSupervisorBinary } from "@slopus/happy-agent-supervisor";

const policy = parseSupervisorPolicy({
    mode: "workspace_write",
    allowedWritePaths: ["/work/project"],
    network: { egress: false, localBinding: false },
});

const child = spawn(
    resolveSupervisorBinary(),
    ["--policy", JSON.stringify(policy), "--", "/usr/bin/env", "node", "build.mjs"],
    { cwd: "/work/project", stdio: "inherit" },
);
```

`parseSupervisorPolicy(value)` validates against the TypeBox schema and throws a
readable error listing every offending field; the schemas and their `Static`
types are exported if you want to compose them yourself.

`resolveSupervisorBinary(binaryPath?)` returns the executable for the current
host, and `resolveLinuxSupervisorBinary(architecture, binaryPath?)` returns a
Linux one regardless of host. Both accept an explicit path that wins over
lookup — useful in tests and for a locally built binary — and both fall back to
this repository's `native/target` build directories when the optional package is
not installed. If neither is present they throw, naming the package to reinstall.

## Command line

Policy and command are ordinary arguments, matching Codex's direct `sandbox-exec -p` invocation:

```sh
happy-agent-supervisor --policy '{"mode":"workspace_write","network":{"egress":false,"localBinding":false}}' -- /bin/sh -c 'printf "%s\n" "$VALUE"'
happy-agent-supervisor --policy-file /trusted/policy.json -- /usr/bin/env
```

Exactly one of `--policy` and `--policy-file` is required, and everything after `--` is the target
command. Policy files are read and closed before sandbox setup. Policy JSON is limited to 1 MiB and
rejects unknown fields. The direct form creates no inherited descriptor beyond ordinary stdin,
stdout, and stderr.
A supervisor-level failure — a bad argument, an invalid policy, an enforcement
step that would not apply — exits `125` with a message on stderr, which keeps it
distinguishable from the workload's own status. Otherwise the workload's exit
status is reproduced as its own.

## TCP connections from the caller's network

```sh
happy-agent-supervisor --connect <host> <port>
```

This mode is not a sandbox. It applies no policy, creates no namespace, and
changes no privilege: it is an ordinary unprivileged TCP client that keeps every
namespace, Seatbelt profile, and seccomp filter its caller already had. Started
by a restricted command, it has exactly that command's network. It exists so a
product can open a connection from inside a container with `docker exec`, using
the binary already mounted there, without assuming the image carries any network
tool. `--connect` stands alone; combining it with a policy or a command exits
`125`.

The host is resolved by the system resolver in the caller's own namespace —
inside a container, that container's `/etc/hosts`, DNS servers, and network
aliases — and is otherwise used exactly as given. IPv6 literals are written
without brackets. Each resolved address is tried in order.

Standard input and output carry frames: one type byte, a 32-bit big-endian
payload length, and at most 64 KiB of payload.

| Frame | Direction        | Meaning                                                                 |
| ----- | ---------------- | ----------------------------------------------------------------------- |
| `R`   | helper to caller | Connected. Payload `happy-agent-connect/1`. Always the first frame.     |
| `D`   | both             | Bytes on the connection; never empty.                                   |
| `F`   | both             | Half-close: the sender sends nothing more. Empty payload.               |
| `X`   | helper to caller | Failed. Payload is a Node-style code, a space, and a message; exit `1`. |

Nothing is written before the connection is established, and the caller must
not send a frame before `R`. A remote half-close becomes `F` while the caller
may keep sending; a caller `F` shuts down the socket's write side while replies
keep arriving. The helper exits `0` once both directions have finished.

The end of standard input is an abort, not a half-close. Input is watched before
the name is resolved, so ending the transport stops the helper at once — while
it is still resolving or connecting, or after a remote end that ignores the
half-close — and closes the connection. A malformed frame, a frame before `R`,
or data after the caller's `F` exits `125`.

## Policy

The policy names match `ComputePermissions`:

```json
{
    "mode": "workspace_write",
    "allowedReadPaths": [],
    "deniedReadPaths": [],
    "allowedWritePaths": [],
    "deniedWritePaths": [],
    "network": {
        "egress": true,
        "allowedHosts": [],
        "localBinding": false
    }
}
```

`mode` is one of `read_only`, `workspace_write`, `auto`, or `full_access`. For
`workspace_write` and `auto`, the process working directory is the workspace
write root — the cwd is the single source of truth, so it is not repeated in the
document. Denials win over grants. Linux write-denied paths and writable roots
must already exist so the supervisor never creates a user-visible mount point
while privileged.

## Outgoing proxy

Filtered egress is asked for by adding `network.outgoingProxy`, which names only
the front-ends to offer inside the sandbox:

```json
{
    "network": {
        "egress": true,
        "allowedHosts": ["example.com", "*.internal.example.com"],
        "localBinding": false,
        "outgoingProxy": { "frontEnds": ["http", "socks5"] }
    }
}
```

The supervisor provides the whole proxy. It forks an egress process before the
sandbox exists and joins the two with a socketpair, so the caller supplies no
descriptor and no token, and nothing inside the sandbox reaches the proxy — or
anything else — by address. The workload is given ordinary `HTTP_PROXY` and
`ALL_PROXY` addresses on loopback, carrying a secret generated for that one
invocation; both front-ends refuse a client that does not present it, as HTTP
Basic and as RFC 1929 respectively.

The egress process decides every destination. The requested name must match one
`allowedHosts` entry exactly or under one `*.suffix`, and the address that name
actually resolved to must not be loopback, private, link-local, or multicast
unless the policy named that IP literal directly. A bare `*` is refused: open
egress is expressed by configuring no proxy at all, and an empty list with a
proxy configured reaches nothing.

Two optional fields narrow a non-empty `allowedHosts`. A name matching any
`deniedHosts` entry, in the same syntax, is refused even when an allowed entry
also matches it. When `allowedPorts` is present, it lists the only destination
ports any allowed host may be reached on; it cannot be empty.

Egress with a non-empty `allowedHosts` and no proxy fails closed, because nothing
would be enforcing the list. A host list with egress disabled is already enforced
by the isolated network namespace. No TLS is terminated anywhere, so the boundary
is which host may be reached rather than what is sent to it.

## Strict workspace services

The optional `service` policy selects a separate mandatory boundary. It currently requires
Linux with working user/mount/PID/network namespaces and a delegated cgroup v2 parent with
`memory` and `pids` enabled. The daemon must already run inside that delegation (normally in
a sibling leaf cgroup). Startup never changes service privileges, host cgroup delegation,
AppArmor, or global sysctls. macOS and Windows service launches fail closed; their ordinary
shell behavior is unchanged.

Service input mounts also require recursive `mount_setattr` device denial (Linux 5.12 or
newer). Selected inputs remain live and read-only; host edits are intentional. Linux named
pipes in those selected inputs retain their IPC semantics, an accepted first-version edge
case, while device-file access and Unix socket creation are blocked.

The trusted controller supplies an empty private root, explicit read-only input mounts,
private scratch paths, an execution identity, resource limits, and a private bridge socket.
`controllerPid` must identify the direct launching process. Before creating runtime resources,
the supervisor records its PID and kernel start time in `process.json` beside the bridge.
Recovery must check that identity as well as cgroup emptiness; an absent cgroup alone does not
prove that a supervisor still setting up its sandbox has exited.
Before namespace setup can continue, the supervisor atomically records `executionReady: true`
and the stable identities of its namespace-init and optional egress children. Recovery must
also confirm those native owners have exited: they can still hold mounts or bridges after
the workload cgroup becomes empty. A missing or incomplete startup record is ambiguous after
controller loss; retain the workspace and report blocked cleanup instead of guessing.
The private `started` file is empty before command admission, `1` once the sandboxed command
is admitted, and `E` if exec itself fails. This distinguishes sandbox startup failure from
an application's nonzero exit without interpreting untrusted command output.
Pass service policies through a controller-owned, mode-0600 `--policy-file` beneath the
daemon's protected private storage, not through command-line JSON: process listings must
not reveal the bridge credential. The controller owns that file's lifecycle too.
The service sees a fixed system runtime, selected files below `/workspace`, a private home,
and private temporary storage. It receives a clean environment. Pathname Unix sockets are
blocked even if a socket is subsequently inserted into an input directory. Overlapping
scratch paths need an existing mount point inside the read-only input; no host directory is
created for that purpose.

Service IPC is namespaced too. The service syscall boundary prevents creating replacement
namespaces, remounting resource controls, or using io_uring to bypass socket restrictions.
Unix socketpairs are unavailable as well, since reconnectable datagram pairs would bypass
pathname-socket denial. Commands that require Unix-socket IPC need a different runtime design;
service startup never relaxes this boundary automatically. Pipes and inherited stdin/stdout work.

The controller authenticates to the bridge using the execution's 64-byte hex token. The
bridge returns one byte (`1` for a connected endpoint, `0` for an unreachable endpoint),
then relays with bounded buffers to the single declared loopback port. This is private native
transport, not the HTTP API: the daemon additionally enforces API authorization and HTTP-only
forwarding. Never expose the socket, token, or native policy to page JavaScript or tool results.
Outbound service grants match exact hostname/port pairs and never permit private IPs.

The workload enters its cgroup before executing. Its descendants remain subject to the same
memory/process limits, including detached children. The supervisor follows its owner's death;
namespace-init death kills the workload tree. Normal completion checks that the cgroup is empty
before removing it. After abrupt supervisor death, the controller must independently confirm
the retained cgroup is empty and all runtime handles are closed before deleting workspace files.

## Process hardening

The supervisor runs as the same user as the workload and holds the workload's
only route out of the jail, so before it forks anything it makes itself harder
to read: non-dumpable on Linux, debugger attachment denied on macOS, and core
dumps disabled. The egress process asks for the same again after the fork,
because macOS gives a child fresh process flags. Any of these failing stops the
run rather than continuing unprotected.

It also drops `LD_*` and `DYLD_*` from its own environment, so nothing chosen by
the caller is loaded into the process that is about to become the boundary. The
workload's environment is taken before that happens and passed on unchanged: a
sandboxed build may legitimately need `LD_LIBRARY_PATH`, and the workload can set
these variables for its own children in any case.

## Building from source

The native workspace lives in `native/` and pins its own Rust toolchain.

```sh
pnpm build              # TypeScript API into dist/
pnpm build:native       # host supervisor binary into native/target/release/
pnpm test               # TypeScript tests
pnpm test:native        # Rust behavior tests, which need the host's real kernel
```

A binary built this way is picked up automatically by the resolvers, so a
checkout works without any published package installed. Release packaging and
publishing are described in [`release/README.md`](release/README.md).
