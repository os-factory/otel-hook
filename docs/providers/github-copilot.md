# GitHub Copilot hook contract

Status: **experimental** — derived 2026-12-12 from GitHub's published hooks
reference and VS Code 1.150.0 (2026-12-09); no live session replayed yet (see
`src/providers/github-copilot/maturity.ts`).

## One runtime, three hosts

VS Code agent mode has two hook implementations:

- the **Copilot harness**, introduced in 1.140 and the default for new
  sessions since 1.143. It is the same runtime as the **Copilot CLI** and the
  **Copilot cloud agent**, configured by `.github/hooks/*.json` (`version: 1`);
- the **Local harness** (the original "Agent hooks (Preview)" of 1.109),
  deprecated in 1.146 and scheduled for removal in February 2027.

This adapter targets the Copilot harness, so it covers VS Code, the CLI, and
the cloud agent. No documented signal distinguishes those three hosts from one
another (UNCONFIRMED in every source checked), so they share one provider id.

Sources: docs.github.com/en/copilot/reference/hooks-reference ("Hook events",
"Hook event input payloads", "Exit codes for command hooks");
code.visualstudio.com/docs/copilot/customization/hooks; VS Code release notes
1.109–1.150; microsoft/vscode at 1.150.0
`extensions/copilot/src/extension/chat/vscode-node/chatHookService.ts`.

## How the hook is invoked

`.github/hooks/<any>.json` in the repository (VS Code, CLI, cloud agent), or
`~/.copilot/hooks/` (VS Code, CLI):

```json
{ "version": 1, "hooks": { "preToolUse": [ { "type": "command", "bash": "...", "powershell": "...", "timeoutSec": 10 } ] } }
```

**Event-name casing selects the payload format.** camelCase keys (`preToolUse`)
receive camelCase payloads; PascalCase aliases (`PreToolUse`) receive a
snake_case "VS Code compatible" format whose field names are Claude Code's. This
adapter models only the camelCase format, because the snake_case one cannot be
told apart from Claude Code by field names.

**camelCase payloads do not name their event** (no `hookEventName`). Each
registered command therefore names it:
`otel-hook run --provider github-copilot --event preToolUse`. The adapter reads
the event from `--event` and never from field shapes.
`integrations/github-copilot/otel-hook.json` is the ready-to-copy document.
`otel-hook setup` does not write it yet: the shared planners register one
command for every event (`src/install/support.ts`).

stdout and exit codes: exit 0 with empty stdout is "no output, default
behaviour" for every event; any non-zero exit on `preToolUse` **denies the
tool**. The CLI always exits 0 and writes nothing.

## Events

| Event | Canonical event | Notes |
| --- | --- | --- |
| `sessionStart` | `session.start` | `initialPrompt` is not forwarded |
| `sessionEnd` | `session.end` | `complete`/`user_exit` → completed, `abort` → aborted, `error`, `timeout` |
| `userPromptSubmitted` | `prompt.submitted` | prompt is content |
| `preToolUse` | `tool.start` | runtime tool names (`bash`, `view`, `edit`, …) |
| `postToolUse` | `tool.end` | `toolResult.resultType` → outcome; `textResultForLlm` is content |
| `postToolUseFailure` | `tool.end` (error) | `error` is content |
| `preCompact` | `compaction.performed` | `trigger` auto/manual |
| `agentStop` | ignored | no model, usage, or generation id |
| `subagentStart` / `subagentStop` | ignored | `subagentStart` has no `agentId` to pair; events *inside* a subagent carry `agentId` and are stamped with it |
| `errorOccurred` | ignored | a host error, not an otel-hook error |
| `userPromptTransformed` | ignored | restates the submitted prompt |
| `permissionRequest`, `notification` | ignored | CLI interaction notices |

Registered by default: `sessionStart`, `sessionEnd`, `userPromptSubmitted`,
`preToolUse`, `postToolUse`, `postToolUseFailure`, `preCompact`.

## Fields

Common: `sessionId`, `timestamp` (epoch ms, numeric — the snake_case formats use
an ISO string), `cwd` (hashed, never exported), and inside a subagent
`agentId`, `agentType`, `parentAgentId`. `toolArgs` is typed `unknown`; the
documented test fixture passes an object (whether some hosts send a JSON string
is UNCONFIRMED).

## Tool pairing and delivery identity

No camelCase payload carries a tool-call id or any other per-callback id. Tool
start and end are paired on a digest of session, tool name, and key-sorted
arguments; two concurrent identical calls of the same tool would share it.
Delivery identity is declared `none`, with a gap per event.

## Usage and cost

No hook payload carries a model id or token usage. Copilot's native
OpenTelemetry export does: VS Code Local harness `github.copilot.chat.otel.*`
settings (since 1.119); Copilot harness `COPILOT_OTEL_ENABLED`,
`OTEL_EXPORTER_OTLP_ENDPOINT`, or `COPILOT_OTEL_FILE_EXPORTER_PATH`. The hooks
add canonical lifecycle events and worktree attribution on top.

## Detection, and a Claude Code caveat

Detection needs `--event`; with it, the numeric `timestamp` plus camelCase
`sessionId` make the payload unambiguous. Note that the Copilot harness **also
runs a repository's `.claude/settings.json` hooks**, with snake_case payloads. A
repository that registered `otel-hook run --provider claude-code` there will
see Copilot activity reported as `claude-code`. Those payloads carry a
`timestamp` string, which Claude Code's documented fields do not have, but
`--provider` takes precedence over detection.

## Open questions

- Live captures from VS Code, the CLI, and the cloud agent.
- `toolArgs`: object or JSON string.
- A tool-call id, if one exists.
- Whether turn, subagent, and error events can map without inventing facts.
- Whether the claude-code adapter should refuse Copilot's snake_case payloads.
