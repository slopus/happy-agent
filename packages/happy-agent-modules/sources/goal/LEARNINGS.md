# Goal learnings

## A stored goal no longer drives the agent loop

A standing objective used to send a continuation after each normal turn, repeatedly waking
coordinators. Steve removed the model-facing tools. The module keeps only the stored state and
its public operations and events, including the original migration. Existing active records are
inert, and neither restoring nor mutating one can start another run or interrupt unrelated work.
