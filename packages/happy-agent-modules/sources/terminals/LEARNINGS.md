# Terminals — learnings

## Closing a terminal is instant and violent

`stop` used to send the hangup and then wait for the process to exit, with no bound. A shell that
stays through the hangup held the request open forever, and because an HTTP mutation holds the
daemon's drain open, one stubborn terminal could leave a daemon draining and never finishing.

Closing a terminal is now immediate: `kill` sends `SIGKILL`, with no grace period and no polite
first ask, so the terminal is gone the moment the user closes it. `stop` waits only for the kill
to be reaped, and after two seconds fails with `unavailable` instead of waiting. Disposing a
terminal ignores that failure so a folder, a workspace, or a shutting-down daemon still closes.

## Archiving must not wait for shells to die

`closeScope` and `closeProject` existed but nothing called them, so archiving a workspace left its
shells standing in a folder that was about to be deleted. They are now driven from the two catalogs'
archival events — the catalogs still know nothing about terminals.

The subscription must not be awaited by the archival, though. Both catalogs invoke post-commit
subscribers with `await`, and disposing a terminal can take the full two-second reap timeout per
session, so an archival that awaited its closures would answer minutes late for a folder full of
stubborn shells. Each closure is started and tracked instead, and `close()` waits for the tracked
set so shutdown still ends only once they are done.

Closing behind the archival opens a race with `create`, which resolves its folder and starts a
pseudo-terminal without holding the scope lock. A collection therefore knows it has been disposed,
and a session that arrives after that is disposed and refused rather than joining a collection
nobody holds. Closing takes the same lock that installs a collection, so the two orders are the
only two possible, and neither leaves a live shell in an archived folder.

## A terminal runs on its folder's machine

Terminals used to spawn a pseudo-terminal on the daemon's machine, through node-pty under Node and
`Bun.Terminal` under Bun. Once folders can live on runners, a shell on the daemon would stand in a
folder that is not there. A terminal is now one of the folder's machine's product programs: the
module asks the runners module for that machine — this one, or the runner holding the folder — and
starts the shell with `processes.start` under a terminal. Local and runner terminals share that one
path, and the module carries no pseudo-terminal code of its own.

The compute starts terminals only under Bun, the runtime the Happy Agent binary runs on; node-pty is
for the gym's own harness, not the product. Without a named shell, a POSIX machine runs its own
`$SHELL`, which only that machine knows, so the terminal starts `/bin/sh` and execs it there.

A daemon run from sources under Node used to answer an opaque `500 internal` when a terminal was
opened, because the compute's ENOTSUP refusal fell through as an unknown error. A compute that
cannot host a pseudo-terminal — this machine outside Bun, or a runner without terminals — now
becomes `TerminalError("unsupported")`, answered as `501 unsupported` with the compute's readable
reason. The gym's Node lane proves it.

## Ctrl+C reaches a Windows terminal's programs

On Windows, Ctrl+C in a terminal did nothing: `ping -t` kept running in PowerShell and in cmd. The
desktop sent `\x03` and the console turned it into a Ctrl+C event, but every program ignored it.
The daemon starts detached, which on Windows is a new process group, and that makes it ignore
Ctrl+C. Windows passes that flag on to every program the daemon starts. node-pty clears it for its
child; Bun's terminal does not.

The compute now clears the flag in its own process for the one synchronous terminal spawn, then
sets it back, so the shell answers Ctrl+C and nothing else the daemon starts changes.

## A terminal is its shell's controlling terminal

With fish as the login shell, a terminal ended at once with "Exited 1" and
`setpgid: Inappropriate ioctl for device`. On macOS and Linux, Bun makes a terminal the program's
controlling terminal only when `Bun.spawn` opens it for that spawn, not when it is handed a
`Bun.Terminal` made beforehand (oven-sh/bun#33237). The compute did the latter, so every shell ran
without one: Ctrl+C reached nothing, bash and zsh had no job control, and fish refused to start.

The compute now passes the terminal's options to `Bun.spawn` there, so the shell leads its own
session with the terminal as its controlling terminal, as it did under node-pty. Windows has no
controlling terminal and keeps the terminal it made beforehand. Agent commands that run under a
pseudo-terminal are not terminals and stay as they were: a shell that leads a session hangs up its
foreground group when it exits, which would end the programs a command leaves running.
