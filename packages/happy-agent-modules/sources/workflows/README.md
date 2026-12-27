# Retired workflow migrations

Workflows ran a sandboxed Python script that started agents. The feature was removed. Only its
immutable migrations remain here: runtime registers them under the `workflows` name without tools
or hooks, so existing installations keep their migration ledger and their saved runs, which nothing
reads.

`[features] workflows` in `happy.toml` is still accepted and ignored, so a settings file that names
it keeps loading. The configuration API still reports `workflows`, always as `false`, because a
published field is never removed.

Agents a workflow had started stay ordinary saved agents, and old workflow tool calls stay ordinary
saved tool calls.
