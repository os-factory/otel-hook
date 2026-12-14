# Session context

A harness that runs coding agents often knows things about a session that the
agent's own process does not: which unit of work it is on, which attempt, which
checkout. A session can also move from one to another while its process, and
so its environment and its OTLP Resource, stay the same. Session context lets
the harness tell otel-hook, so that every record the session produces from then
on says so.

otel-hook is generic here. It knows nothing about work units or attempts. It
reads an attribute map from a file the harness writes, and puts it on records.

## Turning it on

Set the directory in the configuration file:

```json
{ "sessionContext": { "dir": "/home/dev/.har/sessions" } }
```

or on the hook command, where it overrides the file:

```bash
otel-hook run --provider claude-code --session-context-dir /home/dev/.har/sessions
```

The path must be absolute. There is deliberately **no environment variable**:
Claude Code strips `OTEL_*` variables from the hook processes it starts, so a
variable would silently do nothing there. Without `sessionContext.dir` nothing is
read.

`otel-hook doctor` reports the `session-context` check (off, or the file layout
it reads), and its configuration snapshot says `session_context.enabled`, never
the path.

## Layout

```text
<dir>/<agent-tool>/<session-id>.json
```

One file per agent session. `<session-id>` is the provider's own session id (the
one otel-hook exports as `otelhook.session.id`). `<agent-tool>` comes from the
detected provider:

| otel-hook provider id | `<agent-tool>` directory |
|-----------------------|--------------------------|
| `claude-code`         | `claude_code`            |
| `codex`               | `codex`                  |
| `cursor`              | `cursor`                 |
| `gemini-cli`          | `gemini_cli`             |
| `antigravity`         | `antigravity`            |

The first three are the names HAR writes. The table is
`SESSION_CONTEXT_AGENT_TOOLS`. A provider not in it has no session context.

A session id that cannot be a file name (separators, `..`, a leading dot, more
than 200 characters) is never looked up.

### Subagents

A subagent reports its parent's session id, so by default its events use its
session's file. A harness that knows a subagent works elsewhere (it launched a
slot of its own) can give that subagent its own file:

```text
<dir>/<agent-tool>/<session-id>/subagents/<subagent-id>.json
```

`<subagent-id>` is the provider's own subagent id, the one otel-hook exports as
`otelhook.subagent.id` (Claude Code's `agent_id`). It follows the same file-name
rule as a session id. The file has the same format, and may say
`"subagentId"`; when it does, it must match the file name.

## File format (version 1)

```json
{
  "version": 1,
  "agentTool": "claude_code",
  "sessionId": "8f0c…",
  "segments": [
    {
      "from": "2026-11-25T10:02:11.000Z",
      "to": null,
      "reason": "launch",
      "attributes": {
        "factory.work_unit.id": "416",
        "factory.attempt.id": "2e622700-…",
        "factory.slot.id": "1",
        "vcs.ref.head.name": "next-77b6-har-agent-1-w9jz"
      }
    }
  ]
}
```

- `version` must be `1`. Any other value and the whole file is ignored.
- `from` and `to` are ISO-8601 instants with a zone (`Z` or `±hh:mm`). `to` is
  `null` while the segment is open.
- `reason` is for the writer and for people; otel-hook does not read it.
- `agentTool` and `sessionId` are optional. When present, they must match the
  directory and file name the file was read from, or the file is ignored.
- `subagentId` is optional and belongs in a subagent's own file only. A file at
  a session's path that names a subagent, or a subagent's file that names
  another one, is ignored.
- Unknown extra fields are tolerated.

The writer should replace the file atomically (write, then rename) and keep it
small; files over 256 KiB are ignored.

## What happens on each hook event

1. The core (never a provider adapter, ADR 0003) reads the one file for the
   invocation's session, and, for each subagent the callback's events were
   emitted inside, that subagent's own file (at most 8 per callback). Each is
   one bounded read, 100 ms at most; never a scan.
2. For each canonical event, it picks the segment in force at the event's time:
   `from <= t` and (`to` is `null` or `t < to`). Should segments overlap, the
   one that started last wins. A subagent's event takes the segment in force in
   its own file first, and its session's only when its own has none (or there
   is no own file).
3. Its attributes are put on **every record** the event produces: spans, log
   records, and metric points.

Attributes are screened first. A key is dropped, on its own, when it is:

- `factory.local` or under `factory.local.*` (local-only in the Factory Commits
  telemetry profile);
- one otel-hook sets itself: `session.id`, anything under `otelhook.*`,
  `trace_id`, `span_id`, `parent_span_id`, `gen_ai.conversation.id`;
- `service.name` / `service.namespace`, malformed, or secret-like (the same key
  rules as custom resource attributes);
- not a string, a finite number, or a boolean; or a string over 2048 characters.

At most 64 attributes per segment are kept.

## Precedence over the Resource

Session context overrides the same keys from the Resource. A session that moved
from attempt A to attempt B still has A in its environment; its records say B.

A context that names no `factory.attempt.id` does not override the Resource's
`factory.*` keys when the Resource names one; it only fills in (see
[Precedence](#precedence) below).

- **Records.** The context is layered over the Resource's passthrough
  namespaces (`har.*`, `factory.*`, `vcs.*`) on every span and log record, and
  is on every metric point. otel-hook's own per-event attributes stay on top:
  `session.id`, `otelhook.*`, `gen_ai.*`, the hex trace ids, and an event's
  resolved worktree target (ADR 0008), which still wins for the keys it sets,
  such as `vcs.ref.head.name`. Touching a file in a worktree does not change
  the work identity; the context does.
- **Resource.** For each export, a key the Resource already carries and the
  context sets is rewritten to the context's value, on traces, logs and metrics,
  for every destination, and in the retry spool. The context adds no new key to
  the Resource: the Resource describes the producer, and the context's keys are
  on every record already. If the events of one export disagree on a key (a
  segment boundary inside one callback), that key is left as it was on the
  Resource; each record still carries its own value.

Both halves are needed: some backends index only record attributes, others read
the Resource, and neither should see the stale value.

## Worktree context

Session context describes a *session*. A harness that gives each piece of work
its own git worktree can also describe the *worktree*, so that whatever touches
it — this session, another one, a subagent — is attributed to that work.

It writes `work-context.json` into the worktree's git directory:

- a linked worktree: its own git dir (`.git` file → `gitdir: <common>/worktrees/<name>`);
- a main worktree: `.git/`.

```json
{
  "version": 1,
  "scope": "worktree",
  "writtenAt": "2026-12-09T10:00:00.000Z",
  "attributes": {
    "factory.work_unit.id": "416",
    "factory.attempt.id": "2e622700-…",
    "factory.slot.id": "1",
    "vcs.repository.url.full": "https://github.com/acme/app"
  }
}
```

A `"scope": "repository"` file in the common git dir describes the whole
repository; only its `vcs.repository.url.full` is used.

Reading it is part of locating a worktree (ADR 0008): no `git` process, no
scan, and nothing extra to configure.

1. The worktree's own git dir `work-context.json`.
2. Else the common git dir's, **only** if its scope is `repository`. For a main
   worktree this is the same file as step 1. A `worktree`-scope file in the
   common dir is the main worktree's own and never applies to a linked one.
3. Else none.

Files over 16 KiB, invalid JSON, a `version` other than `1` or an unknown
`scope` are ignored; unknown top-level fields are tolerated. Attributes are
screened exactly like a segment's (above), and `vcs.ref.head.name` is also
dropped: the branch comes from git, so renaming it changes nothing. The read is
cached with the rest of the worktree probe (5 s) and bounded by the same budget
(50 ms per callback). Write it atomically (temp file + rename).

## Precedence

For each record, most specific first:

| Source | Applies to | `otelhook.attribution.source` |
| --- | --- | --- |
| Worktree context of the event's own target (a file the tool call named, or the directory its command ran in) | tool events | `tool-target` |
| Worktree context of the session's directory (payload `cwd`) | `session.start`, `prompt.submitted`, tool events, generations | `session-home` |
| Session context segment in force: the subagent's own file first, then the session's | every event | `session-context` |
| Resource (`har.*`, `factory.*`, `vcs.*`) | every record | `resource` |

Model-request generations (Claude Code with `readTranscriptUsage`, one
generation per request) name no worktree, so they take their own rules first:

| Rule | `otelhook.attribution.source` |
| --- | --- |
| The request's own tool calls (reads or writes, read from the transcript's `tool_use` blocks) land in exactly one worktree that declares work | `request-tools` |
| The last worktree that declares work this agent *wrote* in (Write, Edit, MultiEdit, NotebookEdit) before the request. Reads never move it. A subagent's place spans its whole life — a request before its first write takes the place that write sets; a main thread's spans the current prompt | `agent-place` |
| The session's directory | `session-home` |
| The session context in force — or, when none is, a segment that opens later in the same turn (the prompt that created the work belongs to it) | `session-context` |
| A subagent's request with none of the above takes its own context's segment (`session-context`), else the parent session's directory or context | `parent` |

The place is persisted per session and agent in the state store, beside the
transcript cursor (`place:<session>:<main | agent-digest>`), as the screened
attribute map only — never a path. The tool calls' paths are resolved through the
same locator as tool targets and dropped.

A source **declares work** when it has `factory.attempt.id`. The first source
that declares work supplies every `factory.*` key — on records it replaces the
Resource's whole `factory.*` set, so no record mixes two declarations; any later source that
declares *other* work contributes nothing. A source that declares no work (a
repository-scope file, a slot with no attempt) only fills in keys nothing more
specific set, and never a `factory.*` key once something declares work. Every
span and log record says which source won in `otelhook.attribution.source`
(`none` when nothing applied).

## Fail-open

No file, an unreadable or oversized one, invalid JSON, a wrong `version`, a
file naming another session, or no segment in force: nothing is added, and the
hook goes on as if session context were off. The hook never fails because of
it, and an event with no context exports exactly what it exported before.

otel-hook does not know whether the work a segment describes has ended. A
writer that ends that work must close the segment (set `to`); a segment left
open stays in force.

## Many sessions at once

Each hook process reads the one file of its own event's session, and each export
batch is built from one invocation's events, so sessions never share a stamp or a
Resource: two repositories on the same slot number, two agents in one slot, a
Claude Code and a Codex session that happen to share an id (separate agent-tool
directories), and batches replayed from a spool (each keeps the Resource it was
recorded with). The agent lab's concurrency scenarios check all of these on the
wire with real agents and HAR as the writer (`.har/stages/AGENT-LAB.md`).

What a writer should know:

- **Write atomically** (temp file + rename). A reader that opens a torn or
  momentarily missing file stamps nothing for that event; it never stamps from a
  half-written one.
- **A boundary is as precise as the write.** A writer picks an instant, then
  writes the file; a hook that reads in between still sees the previous segment
  open, so an event in that window (a few milliseconds) carries the previous
  segment. A writer that needs exact boundaries can set `from`/`to` slightly
  ahead of the write.
- **Read-modify-write is the writer's to serialize.** otel-hook only reads; two
  writer processes updating one session's file at once can lose a segment unless
  the writer locks.
- **Records before the first segment carry none.** A session that starts before
  its harness writes the file (an agent whose first act is to launch a slot)
  exports its first events with no context.

## Library

`createDirectorySessionContextReader({ dir })` is the filesystem reader the CLI
uses. A host embedding the library can pass its own `SessionContextReader` to
`createOtelHook({ sessionContext })` or `createHookRuntime({ sessionContextReader })`.
`parseSessionContextFile`, `segmentInForce` and `stampSessionContext` are the
pure pieces. Worktree context is read by `createFilesystemWorktreeLocator`
(`LocatedWorktree.workContext`); `parseWorkContextFile`,
`mergeAttributionLayers` and `stampAttribution` are its pure pieces.
