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

## The wait's wording stays neutral, like Codex's `sleep`

Fable 5.2 sometimes answered a person's question only in its thinking and then called `wait` again
for 45 minutes, over and over. The description spoke of "any new message in this chat" and the
result said "a new message arrived", which read as an invitation to keep holding the turn open for
the chat. The description now reads "Pause for a specified duration, up to 24 hours. … The wait
ends early when new input arrives. Returns the elapsed wall-clock time.", and the result is
"Wait completed after {elapsed}." or "Wait interrupted by new input after {elapsed}.", matching
the neutral wording of Codex 0.154's `sleep`. happy-cluster carries the identical texts, so change
both together. Kirill asked for this change, overriding the core-tool lock for it alone.

## A bot's reach is checked when a message is scheduled and again when it is due

A scheduled message is a promise to reach another agent later, so it is a way around a bot that
keeps its agents inside its own tree. Checking only at scheduling time would let a message promised
before the bot was restricted go out after it. The bot settings module is asked both when the
message is scheduled, which refuses it to the sender at once, and when it falls due, which leaves
it undelivered with the refusal as its failure. Messages to the sender itself and inside the bot's
tree are unaffected.

## A scheduled message keeps the mutation of the run that scheduled it

A scheduled message is delivered after the scheduling run has settled, so it once started a run
that echoed nothing. The schedule now records the `mutationId` its scheduling run answered, from
History's `runMutationId`, and the delivered message carries it, so the run it starts echoes it.

## Timers were tried and reverted

For a day, `set_timer`, `list_timers`, and `cancel_timer` replaced scheduled messages: a timer
could only wake the agent that set it. That was reverted on request, and scheduled messages are
back as master plan 10 describes them. Migration 006 had already shipped to running daemons,
dropping `happy_scheduling_schedules` and creating `happy_scheduling_timers`. Migrations are never
edited or removed once released, and the ledger requires each database's applied keys to be a
prefix of the module's list, so 006 stays as it was and 007 drops the timers table and recreates
the schedules table with all three of its indexes. Fresh databases, databases that stopped at 005,
and databases that ran 006 all end with the same schema; pending timers are dropped, since a timer
has no recipient or text to become a message.
