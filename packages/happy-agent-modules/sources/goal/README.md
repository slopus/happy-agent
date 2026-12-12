# Goal records

`GoalModule` retains stored objectives and the direct read, mutation and event APIs for module
callers. The table and migration remain intact so existing installations can read their records.

```text
module caller -> GoalModule -> happy_agent_goal_state
                            -> transactional and post-commit listeners
```

The module contributes no tools, instructions or turn hooks. An active record has no effect on
agent work. Creating, resuming, pausing or clearing a goal neither sends nor aborts a message.
