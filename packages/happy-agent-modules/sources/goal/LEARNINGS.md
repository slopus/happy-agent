# Goal learnings

## A continuation carries the mutation of the run it continues

A goal continuation started its next run with no `mutationId`, so that run echoed nothing although
the run it continued answered a client's mutation. The continuation now carries that run's
mutation, read from History before the run settles. Each continuation passes it on, so the runs
of a goal started under a mutation keep echoing it as consequences of that request until other
accepted work starts a run that supersedes it, or the goal ends. A continuation after an external
activation follows no run and carries none.

## Goals were removed and restored

Goals were removed for a day because the continuation resent "Continue working toward the active
goal" after every normal turn with no backoff, which spammed long-running coordinators. The
removal was reverted on request and the module is back unchanged, so that complaint still stands
against the continuation. While goals were gone, existing databases kept `happy_agent_goal_state`
and the module's `001-goal-state` ledger row, so the restored module reuses both and needs no new
migration; a database first created while goals were gone gets the table from that same migration.
