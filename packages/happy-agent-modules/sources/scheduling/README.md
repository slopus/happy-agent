# Scheduling

Waiting, and timers an agent sets for itself. Scheduling keeps its own time: it owns the durable
rows, arms its own alarms, and when a timer fires it wakes the agent itself through the agent
collection. Nothing outside the module holds an alarm or wakes an agent for it.

```ts
const scheduling = new SchedulingModule(userEnvironment);
```

The constructor takes only the optional user environment module, which writes a timer's times in
the person's time zone; without it they are in UTC.
Scheduling reads the clock, mints its own cuid2-shaped identities, and holds its own alarms; its
bounds are module constants rather than knobs — `MAX_SCHEDULING_WAIT_DURATION` and
`MAX_SCHEDULING_HORIZON` are 24 hours, `MIN_SCHEDULING_REPEAT` is 1 minute, and an agent may hold
`MAX_SCHEDULING_TIMERS_PER_AGENT` (50) pending timers. The module's tables are its own, created by
its migrations, and every database operation runs on the Drizzle facade from `ctx.db`.

## Waits

Every agent gets `wait` and `wait_until`. Durations are seconds, minutes, hours, and days, as
fields or as text such as `90 seconds` or `1h 30m`; dates are ISO 8601, RFC 2822, or a Unix
timestamp in seconds or milliseconds, and a date already past resolves at once. Both are bounded to
24 hours, which the tool descriptions say out loud.

A wait is claimed in a short transaction, suspended outside every transaction, and settled in
another short transaction, so a day-long wait never holds a write lock. It survives a restart: when
an agent is restored, every row it left waiting is marked suspended; its durable tool call then
runs again, finds its own row, and resumes it for whatever time is left. A suspended row is never the
agent's active interval, so a wait whose call does not come back is not reported as live. Any
answer committed for a wait's call settles that wait in the same transaction, even when the wait
itself has not woken yet.

Three things end a wait: its time arrives, the turn is aborted, or a message arrives for the agent.
The last one comes from `interruptWaits`, which Happy Agent calls when a person submits or steers into a
session — a queued message does not reach the conversation until the current turn ends, and the
wait is what is holding that turn open. `messageAccepted` ends any wait still standing once the
message really is in the conversation. The result is `elapsed` or `interrupted` and always reports
the time that actually passed, never the time that was asked for.

## Timers

Every agent, subtask or not, gets `set_timer`, `list_timers`, and `cancel_timer`. A timer only
ever wakes the agent that set it, so there is no recipient, no message text, and no reach to
check.

- `set_timer({ in, repeats? })` takes the same durations as `wait`, up to 24 hours. A repeating
  timer fires every `in`, at least 1 minute apart, until it is cancelled. It returns
  `{ timerId, nextAt, nextIn }`: the timer's ID, when it fires next in the person's time as
  `Thursday 2026-12-03 09:00 (UTC-8)`, and a countdown such as `5h 59m`.
- `list_timers()` returns the same three fields for each pending timer, soonest first, plus
  `repeats`.
- `cancel_timer({ timerId })` cancels a pending timer. One that already fired, or was already
  cancelled, stays as it is, and another agent's timer does not exist.

The timer takes the durable tool call's ID, so a call replayed after a restart finds the timer it
already set. A timer is `pending`, then `fired` (one-shot) or `cancelled`; a repeating timer stays
`pending` and moves its due time on. Scheduling writes the row and arms its alarm after the commit.
Once the agent collection has started (`afterStart`), every pending row is armed again, oldest due
time first, in bounded batches paged on due time and ID; one that came due while the daemon was
down fires then. Fired and
cancelled rows are forgotten a day after they were due, the next time their agent sets a timer.

When an alarm goes off, one transaction on the module's own context steers
`⏰ Timer <timerId> fired at <now in the person's time>` into the agent as a system message and
records the firing. Steering means an idle agent starts a turn, a busy one reads the notice in the
turn it is taking, and a `wait` it is holding ends. A repeating timer is next due one period after
it actually fired, so a daemon that was down through several periods fires it once rather than
catching up on each. A timer is not a client request, so its notice carries no `mutationId` and
the run it starts echoes none. An agent that is archived or gone by then has the timer cancelled
instead. A firing that fails, for any reason including the database, is logged and tried again a
minute later. An alarm that comes due while its timer is still firing, as a repeating timer's can
when the clock jumps, fires once that firing is over rather than being dropped.

Archiving an agent cancels all of its pending timers in the archival transaction, and erasing it
deletes them.

## Events

Subscriptions are taken after construction and each returns the function that ends it:

```ts
const stop = scheduling.onEvent((ctx, event) => project(event));
scheduling.onEventTransactional((ctx, event) => mirror(ctx, event));
```

Every subscriber receives one detached, deeply frozen event: `wait_started`, `wait_suspended`,
`wait_resumed`, `wait_finished`, `timer_set`, `timer_cancelled`, or `timer_fired`. A wait event carries `activeWait` only when it changes the
agent's active interval.
`onEventTransactional` runs inside the transaction that commits the change, so throwing from one
rejects the mutation that produced it. `onEvent` runs through stdlib `afterCommit(ctx, …)` once the
outermost transaction has committed; nothing there can undo a committed change, so a failing
subscriber is logged through `ctx.log` and the remaining subscribers still see the event.
