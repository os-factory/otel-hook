# Agent live lab

Inner HAR plugin (not published). It runs a **host agent CLI** against a
**scripted LLM mock**, registers **otel-hook** hooks, and checks that lifecycle
events, and exactly the token counts the mock served, show up on the OTLP wire.

Claude Code and Codex are wired. Gemini should get a driver under
`har-plugins/agent-lab/scripts/providers/` and a scenario JSON — not a
second plugin.

HAR's plugin manifest requires a non-empty `verificationStages` list, so
install adds `agent-lab` there. This repository then **removes it** from
`.har/stages.json` `verificationStages` so `har env verify` stays the
typecheck/build/test pipeline. The stage stays registered; invoke it
explicitly.

## Usage is read the way a real installation reads it

No host puts token counters on hook stdin (`docs/claude-code-usage-contract.md`,
finding 1). The lab runs otel-hook the way HAR and real users configure it:
Claude Code with `--claude-transcript-usage`
(`providers.claudeCode.readTranscriptUsage`), so otel-hook reads Claude Code's
own transcript at each stop, and Codex with `--codex-rollout-usage`. The
wrapper (`scripts/otel-hook-wrapper.mjs`) records which hooks fired and keeps
the raw stop payloads; it attaches nothing. (Earlier versions copied the
mock's last usage onto `Stop`, a path no user takes; nothing needs it now.)

Claude Code must persist its transcript for that, so the lab never passes
`--no-session-persistence`.

## Commands

From the repository root, with HAR already initialized (`har env init --profile cli`):

```bash
har env add-plugin ./har-plugins/agent-lab --skip-ci
```

`--skip-ci` only stops HAR from copying a generated CI workflow. The lab has
hand-written ones (see "CI" below), because CI must install a pinned Claude
Code CLI first.

```bash
npm run lab:claude                       # every Claude Code scenario
npm run lab:claude -- --scenario claude-resume,claude-subagent
npm run lab:claude -- --write-fixtures   # also rewrite fixtures/lab/claude-code/
npm run lab:codex
# or, after add-plugin:
./.har/stages/agent-lab.sh
./.har/stages/agent-lab.sh --provider claude-code
./.har/stages/agent-lab.sh --provider codex
```

Skip: `AGENT_LAB=0`. Keep the temp dir: `AGENT_LAB_KEEP=1`. Fail instead of
skipping when the host CLI is missing: `AGENT_LAB_REQUIRE=1` (CI sets it).

## Claude Code: per-request tokens against the mock

`scripts/mock-anthropic.mjs` is the source of truth. It serves every
`/v1/messages` request from a scenario script and logs it: `message.id`,
`request-id`, model, the four usage counters (input, output, cache read, cache
creation, with the TTL split the API sends), when it arrived, its first byte
and its end. Each response gets a unique message id. Usage is streamed the way
the Messages API streams it: input-side counters on `message_start` with
`output_tokens: 1`, final counters on `message_delta`.

A scenario (`scripts/scenarios/claude-*.json`) scripts **threads**. A request
belongs to the thread whose `match` marker is in its first user message (the
session's first prompt, or the prompt a subagent got), and its step is the
number of assistant messages in its history, so the mock needs no state to
serve tool loops, resumed sessions, subagents or concurrent sessions. A step is
a list of content blocks (`text`, `tool_use`), its usage, and optional
`delayMs` (before the response) and `blockDelayMs` (between blocks). A
`{ "repeat": n, "step": …, "usageStep": … }` entry expands to n steps with
distinct counters. A request no thread scripts is answered (zero usage) and
fails the scenario as `unscripted`.

Each scenario then runs one or more `claude -p --output-format json` sessions
(`--session-id`, then `--resume` for later turns), sharing one mock, one OTLP
collector and one otel-hook state directory, and asserts
(`scripts/claude-tokens.mjs`):

- **one generation per request**: for every stop, the request generations
  otel-hook must export are derived from the mock's log, each with its
  `otelhook.generation.id` (`newOpaqueId(["claude-request", session, message.id])`,
  or the merged run's `first..last#n` past 128 requests). Each is exported
  exactly once, under its own session;
- **exact usage**: `gen_ai.usage.output_tokens`, `cache_read.input_tokens`,
  `cache_creation.input_tokens` equal the mock's, and `input_tokens` equals
  input + cache read + cache creation (finding 2's fold); `gen_ai.request.model`
  and `gen_ai.response.model` are the model the mock answered as;
  `otelhook.usage.temporality=delta`, `otelhook.usage.partial=false`;
- **timing**: the generation ends inside its response (first byte .. end,
  ±500 ms), and starts no earlier than what preceded it in its thread (the
  previous request's end, or the launch of `claude`) and no later than the
  request's arrival (±500 ms). Its start is the transcript record written just
  before the request, so a turn's first request starts at the prompt, before
  the `UserPromptSubmit` hooks ran (~300 ms locally); the report gives the worst
  skews;
- **no usage elsewhere**: every other generation (the turn's, a subagent
  run's) carries no `gen_ai.usage.*`; there is a turn generation per turn and
  one subagent-run generation per subagent;
- **totals**: the generations add up to the mock's total, to the
  `gen_ai.client.token.usage` metric (the last cumulative point per series and
  start time) and to what Claude Code printed (`modelUsage`, every model; a
  `--resume`d process prints the session's running total, not its own turn's);
- **nothing counted twice**: no duplicate generation id; after the run, every
  stop payload the hooks received (`Stop`, `SubagentStop`) is delivered to
  otel-hook again, which must export no usage and make no model request;
- **privacy**: the synthetic secret from `widget.txt`, every prompt's text,
  every scripted response text, the lab directory and the sandbox HOME never
  reach an OTLP destination; no log record carries a body; the hook-event
  coverage and canonical event types of the original scenario still hold
  (`scripts/assert.mjs`), and the metrics destination and the traces-only
  destination get what issue #69 says.

| Scenario | What it drives |
| -------- | -------------- |
| `claude-read-then-ready` | One turn: a Read, then the answer (the original scenario) |
| `claude-tool-loop` | (a) One turn of five requests: four Read round trips, then the answer, with response delays |
| `claude-split-response` | (c) Responses of several content blocks (text + two tool_use; two texts), streamed with pauses: one transcript record per block, one message id, counted once |
| `claude-subagent` | (b) A foreground subagent (Agent tool, `run_in_background: false`): parent requests at `Stop`, the subagent's at `SubagentStop`, each once |
| `claude-subagent-background` | (b) A subagent as Claude Code 2.1.3xx starts it by default, in the background: the parent stops, the subagent stops, and its completion notice starts a second parent turn in the same process |
| `claude-resume` | (d) `claude -p`, then `claude -p --resume <session>`: the second process reports only its own turn |
| `claude-resume-fork` | (d) `claude -p --resume <session> --fork-session`: the fork's transcript starts with a copy of the first turn, which it must not report again |
| `claude-concurrent-sessions` | (f) Four `claude -p` sessions at once, one mock, one collector, one state directory: each session's generations are its own requests, under its own session id and launcher `session.id` |
| `claude-many-requests` | (e) One turn of 131 requests: past the 128 request generations a stop reports, consecutive requests are merged in pairs (65 pairs and the last alone), every token kept |

What a scenario cannot drive is left out rather than faked: a context
compaction (the mock cannot make Claude Code compact; `PostCompact` carries no
counters anyway, finding 6), a hook-continued stop (`stop_hook_active`), and a
request the API answers with an error (no usage to count).

Parallel sessions run in a workspace each, with their own launcher
`session.id`, as separate HAR slots would. Two Claude Code sessions under one
launcher `session.id` export the same `gen_ai.client.token.usage` series
identity (the metric points carry no Claude session id), each cumulative from
its own start time; two that start in the same millisecond are
indistinguishable to any receiver. The spans are unaffected.

### Golden fixtures

`npm run lab:claude -- --write-fixtures` writes, for each passing scenario,
`fixtures/lab/claude-code/<scenario>.otlp.json` (every OTLP request otel-hook
sent during the agent runs, in order: path, content type and the exact
`http/protobuf` body, base64, ready to POST to a receiver again) and
`<scenario>.requests.json` (the mock's request log, the request generations it
implies, and what Claude Code printed), each with a provenance sidecar. Lab
paths, home directories, user and host names are replaced and the path-derived
workspace id is the digest of a fixed name; prompts and responses never reach
the wire. `tests/lab/claude-code-fixtures.test.ts` decodes them and checks
them against each other on every `npm test`.

### CI

- `.github/workflows/ci.yml`, job `agent lab (claude code <version>)`: every
  push and PR, Claude Code pinned (`npm install -g @anthropic-ai/claude-code@<version>`),
  `npm run lab:claude`.
- `.github/workflows/agent-lab-nightly.yml`: every night (and on demand, any
  version or dist-tag), the same lab against the latest Claude Code release.

Both run offline: the child `claude` gets an environment built from nothing
(`PATH`, locale, a sandbox `HOME` and `CLAUDE_CONFIG_DIR`, `ANTHROPIC_BASE_URL`
pointing at the mock on 127.0.0.1 and a dummy `ANTHROPIC_API_KEY` /
`ANTHROPIC_AUTH_TOKEN`), so no real key, token or provider switch in the
caller's shell can reach it, and the workflows have no secret. On failure the
lab directory is uploaded as an artifact.

## What the Codex scenario asserts

- Hooks: SessionStart, UserPromptSubmit, PreToolUse, PostToolUse, Stop
  (Codex has no modelled SessionEnd)
- OTLP logs: session.start, prompt.submitted, tool.start, tool.end, generation.end
- Tool span `Bash` (Codex hook stdin names `exec_command` as `Bash`)
- Frozen Stop usage on the generation span matches
  `scripts/scenarios/codex-read-then-ready.json` (`canonicalStopUsage`),
  cache writes included (`gen_ai.usage.cache_creation.input_tokens`)
- Live Codex 0.163 puts no counters on hook stdin. The hook runs with
  `--codex-rollout-usage` and the wrapper attaches nothing:
  otel-hook reads the running total from Codex's own rollout
  (`transcript_path`). The numbers are the session-lifetime cumulative after both
  mock turns (100+180 input, 0+80 cache reads, 40+20 cache writes, 24+8 output)
  and match Codex's own `turn.completed` print totals. The mock reports cache
  writes as Responses `input_tokens_details.cache_write_tokens`, which Codex
  copies to `cache_write_input_tokens`.
- Synthetic secret from `widget.txt` is absent from OTLP bytes and hook dumps
- Default privacy: prompt.submitted log has no body

## Isolation

The runner points `HOME`, the host config dir, the mock base URL, and a dummy
API key at a temp directory; the Claude Code child's environment is built from
nothing, so no credential of the caller's reaches it. For Claude it never uses
`--bare` (that flag skips hooks). Codex uses an isolated `CODEX_HOME`, `--dangerously-bypass-hook-trust`,
and a custom `wire_api = "responses"` provider. Do not copy personal
transcripts or credentials into this plugin.

## E2E proof capture and evidence (issue #56)

The lab's collector is the e2e proof receiver
(`scripts/e2e-proof/otlp-receiver.mjs`): every OTLP request is written to
`<labRoot>/otlp-capture/` (raw body plus decoded JSON, empty bodies recorded).
The hook command carries a synthetic launcher profile (`--resource-attr
session.id=agent-lab-<provider>-session`, `factory.work_unit.id=agent-lab`,
`vcs.*`), and the report's `evidence` field (plus `<labRoot>/evidence.md`) is
the output of `scripts/e2e-proof/check-evidence.mjs` for the same run. It is
informational and does not change the lab's pass/fail. See
`docs/e2e-proof.md` for what each check means and for what was observed when
it was added (Claude Code passes every mechanical row; Codex exports no
`session` span because it has no session-end hook).

The profile is on the hook command rather than in the agent's environment
because Claude Code 2.1.x was observed not to pass `OTEL_*` variables through
to hook processes.

## Concurrency scenarios (session context)

```bash
npm run lab:concurrency
node har-plugins/agent-lab/scripts/run-lab.mjs --scenario concurrency [--only s1,s4]
./.har/stages/agent-lab.sh --scenario concurrency
```

Checks `sessionContext.dir` (`docs/session-context.md`) with many repositories,
slots and agents at once. Needs `claude`, `codex` and `har` (HAR 2.x, the
writer of the context files) on PATH; `AGENT_LAB_HAR` points at another `har`
(a command, or a `.js` entry run with node). Skips when one is missing.

- **HAR is the writer.** Every `har` command runs with a sandbox `HOME` inside
  the lab directory and telemetry off (no Mission Control is contacted), on
  throwaway repositories with a `cli` profile harness. The lab gives `har` the
  session env var an agent gives every command it runs
  (`CLAUDE_CODE_SESSION_ID`, `CODEX_THREAD_ID`), which is all HAR reads to find
  the session, so `har env launch` / `work-bind` write the same files as when an
  agent's shell tool runs them. Scenario 5 needs 200 rewrites in a second, so it
  uses a writer that mirrors HAR's (temp file + rename) plus a deliberately torn
  one.
- **Real agents, mocked models.** Claude Code (`--session-id` preset) and Codex
  run against their scripted mocks, with otel-hook reading their usage itself
  (`--claude-transcript-usage`, `--codex-rollout-usage`); Codex hooks are registered at user level
  (`CODEX_HOME/hooks.json`) because Codex does not load project hooks from a
  linked worktree. The wrapper's `--gate-dir` holds a hook (`hold.<Event>`)
  until the lab has run a `har` command, to bind a Codex session as it starts or
  move a session between two tool hooks.
- **Assertions on the wire.** One collector per scenario. Every span, log record
  and metric point is mapped to its session (`otelhook.provider.id` +
  `otelhook.session.id` / `session.id`) and compared with that session's context
  file: attempt and every other context key from one of its own segments; a log
  record carries the segment in force at its time; a span the segment at its
  start or end; nothing after a segment's `to` keeps its attempt; the Resource
  of a batch (stale `factory.attempt.id` / `vcs.*` put there on purpose) is
  either the stale value or exactly what every record of the batch says.
  A record within 100 ms after a boundary that still carries the previous
  segment is counted as `boundarySkew` (the writer's own write latency), not
  failed.

| Id | Scenario |
| -- | -------- |
| s1 | Two repositories, both slot 1, one Claude Code session each, in parallel; each session's request generations are exactly its own mock's requests (`checkSessionRequestGenerations`) |
| s2 | Claude Code and Codex in one slot; Codex joins with `har env work-bind` |
| s3 | Claude Code in slot 1, Codex in slot 2 of one repository, in parallel |
| s4 | One Claude Code session moves slot 1 -> slot 2 between PreToolUse and PostToolUse |
| s5 | The context file rewritten 200 times while 50 hook processes read it (atomic and torn writers) |
| s6 | One session id under `claude_code` and `codex`; two `har` processes launching one session at once |
| s7 | 20 concurrent hook processes over 4 sessions (start and end of one tool at the same instant): latency with and without context, with one destination down, then concurrent drains: every record once, Resource intact |
| s9 | Two repositories in parallel (as s1), every hook also sending to a hosted-like destination scoped to repository A without `session.id` on metrics: the hosted collector gets A's spans, logs and metric points only, never B's or the stale Resource repository, with the span ids the unscoped collector got |

s7's down destination is a closed port. Its config sets
`exporter.endpointDownMillis: 2000` and the lab waits that long after reviving
the port, because hooks skip an endpoint marked down until its window ends.
Measured before the export budget and down window (one destination down, 20
concurrent hooks): p50 18.8 s / p95 32.2 s with context, p50 30.3 s / p95
32.1 s without. After: p50 1.8 s / p95 2.0 s for the first burst (every process
tries before any has marked it down), p50 0.8 s / p95 1.0 s for the next one
(marked down: spooled without trying), the same as with every destination up.

Scenario 8 (exporter isolation) is the Resource check above, applied to every
scenario's live wire and to the batches replayed from the spool in s7.
