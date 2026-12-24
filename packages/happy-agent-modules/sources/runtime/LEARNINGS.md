# Runtime learnings

## Upstream pooling owns database connection reuse

libSQL client 0.18 returns completed transaction connections to its pool, replacing our
per-transaction close patch. Idle pooled connections are expected while the client is open;
only final client shutdown must release every database handle. Statement finalization remains
necessary for immediate Windows file release before garbage collection.

The process-owner lock must hold an explicit write transaction for its lifetime. A raw
`BEGIN IMMEDIATE` through root `execute` is rolled back when the pooled connection is returned,
silently dropping ownership. Retaining the transaction until release preserves the kernel lock.

## Windows shutdown controls survive graceful cleanup

Closing the tray with the first shutdown handlers removed the user's only Force stop control
while other handlers could still be stuck. Windows now retains its tray through graceful
shutdown and closes it during finalization. Its parent-exit observer also handles abrupt death.

## Module loading belongs in distributed traces

Module timing logs alone did not reveal startup and restoration in the trace viewer. The shared
module wrapper now creates spans for initialization and ordinary hooks, including after-start and
agent restoration, passing the span context into module work so child spans nest correctly. It
preserves synchronous returns, asynchronous completion, and original failures. Raw provider events
remain uninstrumented so streaming deltas cannot flood telemetry.

## Probe startup is not the database responsiveness deadline

The isolated database deadlock test previously allowed four seconds for cold TypeScript imports,
database setup, and its gated tool batch. Under CI CPU contention, startup took over six seconds
even though the database check completed in under 110 milliseconds. The probe now has a separate,
bounded fifteen-second startup allowance. Its one-second deadline after `READY` and every
concurrency assertion remain unchanged, so slow process startup cannot masquerade as a deadlock.

## Shared event streams do not reserve the next frame for one feature

The team mobile-connection test assumed its next event frame was a connection update. An
asynchronous slash-command catalog update legitimately arrived first and failed release checks.
The test now waits for the next integration event while skipping only unrelated event types,
with explicit time and frame-count bounds. It must not filter by the expected member, version,
or payload: the first integration event is still compared exactly, so another member's leaked
connection state cannot be skipped. Real profile updates force unrelated events ahead of both
replayed and live connection updates, making the ordering regression deterministic.

## Disclosure snapshots settle the seeded bot's public catalog

The disclosure reader test waited for its fixture agent's cached catalog, but the built-in Chief
of Staff discovers and publishes its catalog independently. Its initial publication could arrive
after the retained snapshot and look like a reader mutation. Setup now waits for that bot's exact
public catalog and creation events before capturing cursors. The original mutation whitelist,
privacy checks, canonical-record checks, and cursor assertions remain intact.

## Incompatible data changes need a migration in their own module

The startup refusal and `data-version.json` are triggered only by a migration key an older build
does not know, in a module that build has. A change to stored data that an older release would
misread, such as a new document format, must add a migration to the module that owns that data,
even an empty marker. Otherwise the older release opens the data and fails later, while it is
running. Fields that older code ignores need no migration, and neither does a new module.

## Commits do not wait for an fsync

With `synchronous = FULL`, every commit to the daemon's database waited for an fsync on the JS
thread, about 1.8 ms each on the host's NVMe and seconds on a saturated disk. A 30-turn gym run
with five tool calls a turn took 22 s instead of 8 s, and its event-loop lag p99 was 137 ms
instead of 46 ms. The daemon now uses `synchronous = NORMAL` in WAL mode: a daemon crash loses
nothing, and an OS crash or power loss can lose only the commits since the last checkpoint, never
consistency.

It also keeps a 128 MiB page cache, enough that rereading a large conversation is served from
memory: a 34 MB history page read fell from 17 ms to 4 ms, where 64 MiB was too small to help. The
WAL file is truncated to 64 MiB after checkpoints. `mmap_size` was rejected: this libSQL build
maps at most the first 2 GiB of the file, a quarter of an 8 GB database, and it helped no more
than the cache. `temp_store` is already memory in this build.

These settings are per connection, and libSQL's pool opens a fresh, unconfigured connection for
any call that overlaps another, losing even `foreign_keys`. The client is therefore created with
`concurrency: 1`; the queue already admits one statement or transaction at a time.

## Durable commits are requested where the daemon acts outside itself

Kirill asked for FULL only on the writes that must survive an OS crash. The WAL is append-only,
so a crash loses a suffix of commits, and one FULL commit makes every earlier commit durable too.
SQLite refuses to change `synchronous` inside a transaction, and the code that knows a write
matters usually runs inside a transaction someone else opened, so the setting is not chosen at
`BEGIN`. `requireDurableCommit(ctx)` instead marks the transaction carried by `ctx`; right after it
commits, still in the queue and before its after-commit work, the database commits a one-page
rewrite of the unchanged `user_version` at FULL. Outside a transaction it does that at once.
Strace showed exactly one WAL fsync per request.

`requireDurableCommit` lives in the package's shared `impl/durableCommit.ts`, beside the other
cross-module helpers, so modules do not import from `runtime/`; the runtime only registers the
flush and tracks its transactions there.

It is requested where losing a suffix would do visible harm: the tool batch record, before a tool
acts outside the daemon; a person's pending message, before the sender is told it was accepted;
the Happy outbox, before it sends, and the remote sequence it has applied; rotated Cloud and MCP
tokens, whose predecessors the server has already revoked; an exported bot's reply, when it is
owed, when a bridge numbers it, and after each piece is sent; a provider sign-in attempt, so a
restart does not reopen the browser; every Surface change, document edit included, before it is
acknowledged or broadcast; and a person's own decisions: secrets, settings, question answers, and
creating, archiving, or renaming a project, bot, or task. Only the first two are hot. In a 30-turn
gym run they are 180 of 3,630 commits (5%), and the run took 7.7 s against 7.3 s with every
commit at NORMAL and 13.5 s with every commit at FULL. Everything else that is lost is rebuilt,
re-run, or repaired by clients refetching after a version gap.

Agent Base runs durable and reloadable tools again when it recovers their batch, so a tool's
`call.kv.getOrCreate` key must survive whenever the tool's effect does. Keys whose effect is in
this database need nothing: losing the key loses every later commit too. Keys whose effect
lands outside it, a project folder or clone, a subtask's workspace, or a bot or task folder, go
through `getOrCreateDurably`, or the rerun would create a second one under a new ID.

Artifact app data lives in separate SQLite files with no durable flush, and its writes are
people's edits acknowledged as soon as they commit. Those stores stay at `synchronous = FULL`.

## A live PID does not prove who owns a storage lock

`agent.lock` and `auto-agent.lock` name their owner by PID. After a reboot, macOS gave a dead
daemon's PID to a system process, and the daemon refused to start until someone deleted the files.
The lock now also compares the process's start time with the file's modification time: a process
that started after the lock was written cannot have written it. This needs no new field, so it also
recovers locks left by released versions, and older releases, which delete a record they cannot
parse, still read ours. A start time that cannot be read leaves the lock with the live process. The
kernel-backed lock taken when each database opens remains the real guard against two daemons.
