# Provider factory

How a coding agent becomes an otel-hook provider, and the bar every provider
adapter is held to. The agent-facing workflow is the
[`add-provider` skill](../.claude/skills/add-provider/SKILL.md).

## Pieces

| Piece | Where | What it does |
| --- | --- | --- |
| Scaffold | `npm run provider:scaffold -- --id <id> --title "<Agent>"` | Writes a compiling experimental adapter, its conformance kit, a contract fixture with provenance, and an evidence-record template. Never edits existing files; prints the integration checklist. |
| Conformance kit | `tests/providers/<id>/conformance.kit.ts`, registered in `tests/providers/conformance/kits.ts` | The provider-specific data the generic suite needs: hook event names, always-identified events, samples, uncovered events, shared protocols, and a privacy probe. |
| Conformance suite | `tests/providers/conformance.test.ts` | The same checks for every registered provider (below). Fails for a registered provider without a kit. |
| Verify pipeline | `npm run provider:verify -- <id>` (or `--all`) | fixtures → conformance → provider unit tests → build → `providers --json` lists it → built CLI ingests the privacy probe and exports it to a local OTLP receiver. |
| HAR stage | `provider-conformance` (quick tier) | The conformance suite as a named gate in `har env verify`; `PROVIDER=<id>` narrows it. |
| Evidence record | `docs/providers/<id>.md` | The primary-source contract: version observed, invocation, events, fields, usage, detection, open questions. |

For a protocol whose payload does not name its event (GitHub Copilot), samples
and the privacy probe carry an `eventHint`: the suite passes it to detection and
replay exactly as `otel-hook run --event <name>` does, and the e2e suite passes
it as `--event`.

The kit also feeds the CLI end-to-end suite: `tests/e2e/harness.ts` derives
`PROVIDER_CASES` from every kit's privacy probe, so registering a provider puts
it on the CLI-to-OTLP path automatically.

## Conformance checks

Per registered provider:

- **Catalog** — has a title; an `experimental` adapter lists open promotion
  gates and a `stable` one lists none; capabilities are schema-valid; there is
  a registration-support decision in `src/install/support.ts`; every
  `createAdapter()` call returns a fresh instance.
- **Delivery identity** — every hook event either always carries a
  replay-stable identity (`alwaysIdentified`) or documents its gap; the gap
  table names no unknown event; `deliveryIdentifier` matches whether a resolver
  exists.
- **Hostile input** — null, primitives, arrays, empty and nested objects,
  wrong-typed ids, unknown and prototype-polluting event names: no throw, no
  delivery claim, no `internal-error` / `provider-adapter-failure`.
- **Samples** — each is detected by its own adapter; with no `--provider` hint
  it is never attributed to a provider outside `sharesProtocolWith`; it replays
  through the full hook with no `schema-validation-failed`,
  `privacy-policy-violation`, `provider-adapter-failure`, or `internal-error`;
  it emits only lifecycle events the capabilities declare; and it replays to
  byte-identical events.
- **Coverage** — every hook event is exercised by a sample, or listed in
  `uncoveredEvents` with the reason (and removed from there once covered).
- **Privacy** — the probe produces events, and its secret appears in neither
  the events nor the diagnostics.
- **Hook response** — exit 0 and schema-valid for every attribution outcome.

## Known protocol overlap

Running every existing adapter through the gate recorded one overlap: Claude
Code, Codex, and the Gemini CLI share `hook_event_name` / `session_id` field
names, so a `SessionStart` or `SessionEnd` payload with no `--provider` hint is
ambiguous between them, and can be read as `gemini-cli`. Registration always
passes `--provider`, so production traffic is not misattributed; the overlap is
declared in the claude-code and codex kits rather than hidden.
