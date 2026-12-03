# Scheduling learnings

## Wait state belongs to Scheduling

Desktop lists previously had no authoritative interval and reconstructed waiting from running
tool calls. Scheduling now exposes its earliest active durable interval and includes `activeWait`
in wait events only when that interval changes. The indexed query filters active rows before
reading one record, so terminal history never becomes catalog work. Concurrent waits replace
the interval as each earliest wait ends; durable replay emits no duplicate interval change.

Graceful shutdown used to interrupt steerable waits and commit a terminal result, losing the
original interval before restart. The wait tools are now reloadable, and Scheduling leaves the
waiting row intact when the shared shutdown coordinator is stopping the daemon. Explicit abort,
archival, and new messages still settle and clear the wait normally.

## A wait is live only while its tool call is

Desktop showed "Wait ending" through later turns after the agent had moved on, because `waiting`
rows outlived their calls and the active interval kept reporting them. The common cause was a
steering message interrupting a fresh wait: the interruption ends the call's lifetime, the wait
then settled on that same call context, and agent storage refuses a context whose work has ended
("The store cannot be used…"). The settle failed, the error became the call's answer, and the row
stayed `waiting` forever. As the earliest interval, an orphan also hid later waits' changes.
Shutdown could orphan a row the same way, since it ends every root-derived lifetime before agents
reach their reload edge.

Three rules now hold. A wait settles on the module's own long-lived context, never on the call's.
Any answer Agent Base commits for a wait's call settles that wait in the same transaction
(`afterToolCallTransact`), so an abort, close, or error answer cannot leave it behind. When an agent
is restored at start, before its loop runs, every row it left `waiting` becomes `suspended`: a
suspended row is never the active interval, the replayed call resumes its own row with the original
interval, and an orphan whose call never returns stays out of the projection. Recovery runs in
`agentRestoredTransact` rather than `beforeStart` because modules start concurrently, and the
interval change it announces must not reach the API before the event journal has loaded.

Agent Base now restores at start only the agents that owe work, and the rest on first use. A
reloadable wait left by shutdown leaves its agent owing work, but an orphan does not, and would
have kept reporting its interval until something next used the agent. Scheduling therefore names
every agent holding a `waiting` row through `agentsToRestoreTransact`, from the active-wait index,
so recovery still runs at start for exactly those agents.

## Timers replaced scheduled messages and goals

A coordinator that loops forever (start subtasks, react to their reports, start the next round)
needs nothing to drive it: a subtask's or collaborator's final report is steered into its creator
and wakes it even when idle. Goals kept such an agent moving by resending a continuation after
every turn, with no backoff, which spammed the chat every few seconds, so goals were removed.
Scheduled messages could address any agent and carried text, which made them a second messaging
channel with its own bot-reach checks; what an agent actually needs is a periodic safety check
on itself. Both gave way to timers: only for the agent that sets them, with no message text and
no absolute `at` form, and therefore available to subtasks too. Pending scheduled messages were
dropped with their table when timers arrived; nothing converts them.

## A timer's notice is steered and accepted in the firing transaction

Sending would queue the notice behind a busy turn and leave a `wait` holding that turn open, so
the notice is steered: an idle agent starts a turn, a busy one reads it now, and a wait ends. The
steer joins the same transaction that marks the timer fired or moves a repeating timer on, so the
agent is woken and the timer advanced, or neither, and no firing is lost or doubled across a
crash. A repeating timer counts its next period from when it actually fired, so downtime produces
one firing rather than a burst of catch-up firings.

## A timer's notice carries no mutation

Scheduled messages kept the `mutationId` of the run that scheduled them, from History's
`runMutationId`, so the run each one started echoed that client request, and the first timers
carried it the same way. The user decided against it: a timer is not a client request. The agent
set it for itself, and its firings, even the first, answer nobody. Notices carry no `mutationId`,
the runs they start echo none, and Scheduling does not take History.

## A due alarm is never dropped

A timer whose alarm is lost goes quiet until the next restart, with `list_timers` showing
`nextIn: "0s"`. Review of the first timers found three ways to lose one, each now covered by a
test:

- An alarm that goes off while the same timer is still firing used to be ignored. A one-minute
  repeating timer whose firing takes over a minute, as when the clock jumps, arms its next alarm
  already due inside that firing. Such an alarm fires again as soon as the current firing ends.
- A failed firing re-read the row to arm its retry, so a database failure during that re-read left
  no retry. The retry is armed from the timer's ID alone, and the retry itself reads the row.
- Recovery paged on `due_at > last.dueAt`, which skips every timer sharing the last due
  millisecond of a full page. It pages on `(due_at, id)`.

Recovery runs in `afterStart`, not `beforeStart`: a timer that came due during downtime fires as
soon as it is armed, and the agent collection refuses every operation until every module's
`beforeStart` has finished, so firing that early was refused and waited a minute for its retry.
