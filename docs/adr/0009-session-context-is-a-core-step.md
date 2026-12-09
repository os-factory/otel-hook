# ADR 0009: Session context is a core step, and overrides the Resource

- Status: accepted; precedence amendment proposed 2026-12-09
- Date: 2026-11-26

## Context

A harness that runs coding agents knows what a session is working on (a unit of
work, an attempt, a slot) and that this can change while the agent's process,
and so its environment and its OTLP Resource, stay the same. Records therefore
need a per-event source of these attributes that the harness can update at any
time, and that works on hooks whose environment the agent filters (Claude Code
strips `OTEL_*` variables from hook processes).

## Decision

1. The harness writes one JSON file per agent session,
   `<dir>/<agent-tool>/<session-id>.json`, holding time-bounded segments of
   attributes (`docs/session-context.md`). otel-hook reads attribute maps; it
   knows nothing about what they mean.
2. Reading it is a **core step** of the hook, next to target resolution and the
   payload enrichers: a `SessionContextReader` port, injected like the
   `WorktreeLocator` (ADR 0006), with a filesystem implementation. Adapters never
   see it (ADR 0003). The core reads the one file for the invocation's session
   (for a subagent, its parent's), bounded in size and time, never scanning.
3. Each canonical event is stamped with the attributes of the segment in force
   at its own `occurredAt`, as an optional, core-only `contextAttributes` field
   (an additive field, ADR 0002). Events stay self-describing, so every sink,
   including a host's own, sees the stamp.
4. Precedence: context overrides the same keys from the Resource, on records and
   on the Resource itself (only keys it already has) for each export of every
   signal and destination, so a backend reading either sees the same value.
   otel-hook's own per-event attributes (`session.id`, `otelhook.*`, trace ids,
   a resolved worktree target) stay above it, and `factory.local.*` is refused.
5. Configured by the config file (`sessionContext.dir`) or a flag
   (`--session-context-dir`), never an environment variable.
6. Fail-open (ADR 0004): any problem with the file means no stamp, never a
   failed hook.

## Consequences

- A harness can re-attribute a running session without restarting it, and every
  destination agrees on the attribution without a server to re-link it.
- A new context value starts new metric series, because the attributes are part
  of each data point's identity.
- otel-hook cannot tell that the work a segment describes has ended; the writer
  must close segments.

## Alternatives considered

- **Environment variables.** Rejected: filtered by some agents, and fixed for
  the life of the process.
- **Reading the file in provider adapters.** Rejected by ADR 0003.
- **Record attributes only, Resource untouched.** Rejected: a backend that reads
  the Resource would keep reporting the stale value.

## Amendment (proposed): precedence with worktree context

- Status: proposed
- Date: 2026-12-09

### Context

A session can run in one worktree and edit another (an orchestrating agent, a
subagent). Its session context names one piece of work; the worktree a tool
call touched may have declared another (ADR 0008 amendment, `work-context.json`).

### Decision

1. The core attribution step (`stampAttribution`, `src/runtime/work-context.ts`)
   replaces the session-context-only stamp. Per event, most specific first:
   1. `tool-target`: the worktree context of the event's own resolved target,
      when that target came from the tool call (not `session-cwd`);
   2. `session-home`: the worktree context of the session's directory (payload
      `cwd`), for targeted events and generations;
   3. `session-context`: the segment in force, as before;
   4. the Resource, at export.
2. A source **declares work** when it has `factory.attempt.id`. The first that
   declares work wins every `factory.*` key; a later source that declares other
   work contributes nothing. A source that declares no work only fills in keys
   nothing more specific set, and never a `factory.*` key under a declaration —
   including the Resource's.
3. Every span and log record carries `otelhook.attribution.source`
   (`tool-target` | `request-tools` | `agent-place` | `session-home` |
   `session-context` | `parent` | `resource` | `none`).
4. The event carries the source as a core-only `attributionSource` field beside
   `contextAttributes`; adapters cannot set either.
5. **Generations** (one per model request) take, first: `request-tools` (the
   request's own tool calls land in exactly one worktree that declares work),
   then `agent-place` (the last declaring worktree its agent wrote in; a
   subagent's over its whole life, a main thread's within the prompt; reads never
   move it), then `session-home`, then `session-context` — falling forward to a
   segment that opens later in the same turn — and for a subagent with none of
   its own, its parent session's answer, labelled `parent`.

### Consequences

- A tool call into a declared slot is attributed to that slot's work even when
  the session's context names another attempt.
- A model request is attributed to the worktree its own tool calls, or its
  agent's last write, declared — not only to where the session started.
- A context with no attempt no longer overrides `factory.*` keys the Resource
  declares (decision 2). One with an attempt replaces the Resource's whole
  `factory.*` set on records and on the Resource, so no record mixes two
  declarations.
