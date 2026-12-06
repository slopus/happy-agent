# Codex app-server driver

Drives Codex through `codex app-server` (JSON-RPC over stdio) and presents it to
[`protocol/acp`](../../protocol/acp/README.md) as an `AcpAgentConnection`.

- Sessions are threads (`thread/start`, `thread/resume`); prompts are `turn/start` with the
  selected model, effort and sandbox policy, and `serviceTierForTurn` when a speed was chosen:
  `default` for explicit Standard or a speed Codex reported for the model. A Codex whose
  `model/list` has no `serviceTiers` field is not asked for any speed. Without one (Auto) the turn runs at the thread's own speed, whatever Codex was
  configured with.
- `steer` is `turn/steer` against the running turn; `cancel` is `turn/interrupt`.
- Models, efforts and speeds come from `model/list` (`serviceTiers`). The
  `service_tier` option offers `default` and the speeds Codex reported for the thread's model, and a turn
  whose chosen speed the model lacks is refused before it starts. A failed `model/list` stands
  for a minute, then Codex is asked again.
- Happy tools are an `mcp_servers` entry in the thread config, pre-approved; command and file
  approvals go to the client's `requestPermission`.

## Files

- `codexAppServerConnect.ts` — the app-server process, its threads and turns.
- `impl/codexItemUpdates.ts` — app-server items → ACP tool call updates.
- `resolveCodexExecutable.ts` — which `codex` to start: pinned, on PATH, or through `npx`.
