# Codex app-server driver

Drives Codex through `codex app-server` (JSON-RPC over stdio) and presents it to
[`protocol/acp`](../../protocol/acp/README.md) as an `AcpAgentConnection`.

- Sessions are threads (`thread/start`, `thread/resume`); prompts are `turn/start` with the
  selected model, effort and sandbox policy, and `serviceTierForTurn` when a speed was chosen:
  `default` for explicit Standard, or a speed Codex reported for the model. Without a chosen
  speed (Auto) nothing is sent and the turn runs at the thread's own speed, whatever Codex was
  configured with.
- `steer` is `turn/steer` against the running turn; `cancel` is `turn/interrupt`.
- Models, efforts and speeds come from `model/list`. A model takes a speed only when its entry
  carries the `serviceTiers` field, even an empty one: then `default` and the speeds listed there.
  Without the field (an older Codex) no speed is accepted, not even `default`. A chosen speed
  the model cannot take is refused before the turn starts, saying whether this Codex reports no
  speeds, its model list could not be read, or the model lacks that one. A failed `model/list` stands for a minute, then Codex is
  asked again.
- Happy tools are an `mcp_servers` entry in the thread config, pre-approved; command and file
  approvals go to the client's `requestPermission`.

## Files

- `codexAppServerConnect.ts` — the app-server process, its threads and turns.
- `impl/codexItemUpdates.ts` — app-server items → ACP tool call updates.
- `resolveCodexExecutable.ts` — which `codex` to start: pinned, on PATH, or through `npx`.
