# OpenCode hook contract

Status: **experimental** — derived 2026-12-12 from source; no live session
replayed yet (see the promotion gates in `src/providers/opencode/maturity.ts`).

## Version observed

OpenCode currently ships two product lines from `anomalyco/opencode`
(`sst/opencode` redirects there):

| Line | Release | Tag commit | Plugin SDK |
| --- | --- | --- | --- |
| V2 (docs at opencode.ai/docs) | v2.5.1, 2026-12-09 | `d98c6c1` | `@opencode/plugin` |
| V1 (docs at opencode.ai/v1/docs; npm `opencode-ai@latest`) | v1.19.6, 2026-11-17 | `f4e363c` | `@opencode-ai/plugin` |

"V1 plugin implementations do not run in V2" (V2 `build/plugins/migrate-v1.mdx`).
One module can serve both through a default export holding a V1 `server()` and
a V2 `setup()`, supported from 1.18.29 (same document).

## How the hook is invoked

Neither line runs command hooks: there is no shell process with JSON on stdin.
(V1's generated SDK still types an `experimental.hook.session_completed`, but the
1.19.6 runtime config schema has none.) The only extension point is an
in-process plugin, so this provider is a **bridge**:

1. `integrations/opencode/otel-hook-bridge.js` (shipped in the npm package) is
   copied into `.opencode/plugins/` or `~/.config/opencode/plugins/`. V1 globs
   `{plugin,plugins}/*.{ts,js}` (V1 `config/plugin.ts:21`); V2 loads direct
   `.ts`/`.js` files from those directories (V2 `plugins.mdx`).
2. The bridge normalizes both plugin APIs into the `otel-hook/opencode` v1
   envelope (`src/providers/opencode/payload.ts`) and, per fact, spawns
   `otel-hook run --provider opencode` (or `OTEL_HOOK_OPENCODE_COMMAND`, or V2
   plugin option `command`) with the envelope on stdin. Fire-and-forget: it
   never awaits the process or reads its stdout, and swallows every failure.
3. `OTEL_HOOK_OPENCODE_DISABLED=1` turns it off.

`otel-hook setup` does not install it: the install module merges JSON hook
documents and has no planner for writing a plugin file (`src/install/support.ts`).

## Events

| Envelope event | Source (V2 2.5.1) | Source (V1 1.19.6) | Canonical event | Delivery identity |
| --- | --- | --- | --- | --- |
| `session.created` | `session.created` event (`schema/src/session-event.ts`) | `session.created` event, `properties.info` (`schema/src/v1/session.ts`) | `session.start` | session id |
| `prompt.submitted` | `ctx.session.hook("prompt")` | `chat.message` hook | `prompt.submitted` | user `messageID` when present |
| `tool.started` | `ctx.tool.hook("execute.before")` | `tool.execute.before` hook | `tool.start` | `callID` |
| `tool.ended` | `ctx.tool.hook("execute.after")` (fires for `completed` and `error`) | `tool.execute.after` (success only) + `message.part.updated` with tool `state.status = "error"` | `tool.end` | `callID` |
| `generation.ended` | `session.step.ended` / `session.step.failed`, model from the matching `session.step.started` | `message.updated` for an assistant message once `time.completed` is set, first time per `id` | `generation.end` | assistant `messageID` |
| `compaction.ended` | `session.compaction.ended` (`reason: auto/manual`) | `session.compacted` | `compaction.performed` | none |

Not forwarded: V2 `session.usage.updated` (a cumulative session total that would
double-count the per-step deltas), `session.execution.*` (turn boundaries the
canonical model has no event for), and session deletion (not an end).

## Fields

| Envelope field | Copied from |
| --- | --- |
| `sessionID` | V2 `data.sessionID` / tool & session hook `sessionID`; V1 hook `sessionID`, `info.sessionID` |
| `occurredAt` | V2 event `created`; V1 `info.time.created` / `time.completed` / tool `state.time.end`; else bridge clock |
| `directory` | V2 `ctx.location.directory`; V1 plugin input `directory` — hashed, never exported |
| `opencode.version` | V2 `ctx.app.version`; V1 `SessionInfo.version` from `session.created` |
| `parentID` | V2 `session.created.data.parentID`; V1 `SessionInfo.parentID` (set by the `task`/`subagent` tool) |
| `model {id, providerID}` | V2 `Model.Ref`; V1 `AssistantMessage.modelID` / `providerID` |
| `tokens` | V2 `TokenUsage.Info`; V1 `AssistantMessage.tokens` minus `total` |
| `cost` | V2 `Money.USD` on the step; V1 `AssistantMessage.cost` |
| `errorType` | V2 `SessionError.Error.type`; V1 assistant `error.name` — the message is never forwarded |
| `text` | V1 `text` parts of `chat.message` output; V2 prompt hook `prompt` (shape UNCONFIRMED, read best-effort) |

## Usage and cost

In both lines `input` is non-cached input (cache read and write subtracted out)
and `output` is visible output (reasoning subtracted out): V2
`core/src/session/usage.ts` `tokens()`, V1 `session/session.ts` `getUsage`. The
adapter folds them back into canonical inclusive totals
(`src/providers/opencode/usage.ts`). Each envelope is one model request:
`delta`. Cost is OpenCode's own USD figure, `provider-reported`.

## Detection

The envelope carries `bridge: "otel-hook/opencode"` and `bridgeVersion: 1`,
which no other provider's payload has, so detection is exact and unambiguous.
An envelope with the bridge id but another version is reported `weak` rather
than misread.

## Native OpenTelemetry

OpenCode also exports its own telemetry: V2 sends logs and traces (no metrics)
when `OTEL_EXPORTER_OTLP_ENDPOINT` is set; V1 additionally needs
`experimental.openTelemetry: true` for AI SDK spans. Span names and attributes
are undocumented. The bridge adds what native export does not: canonical
lifecycle events, worktree attribution, and usage/cost as otel-hook metrics.

## Open questions

- Live replay of real V1 and V2 sessions through the bridge.
- V2 `PromptInput.Prompt` shape (prompt text extraction is best-effort).
- Whether V2 `ctx.event.subscribe()` is location-scoped or server-wide.
- Whether child sessions should become `subagent.*` events.
