---
name: add-provider
description: Add (or re-derive) telemetry support for a coding agent — opencode, VS Code / GitHub Copilot, Cline, Windsurf, Amp, any new host — as an otel-hook provider adapter. Use when asked to "support <agent>", "add a provider", or to bring an existing adapter up to the provider factory's conformance bar.
---

# Add a provider through the provider factory

The factory is three things: a **scaffold** (`npm run provider:scaffold`), a
**conformance gate** every registered adapter must pass
(`tests/providers/conformance.test.ts`, driven by one kit per provider), and a
**verify pipeline** (`npm run provider:verify -- <id>`: fixtures → conformance →
unit → build → catalog → built-CLI-to-OTLP e2e). Read `docs/provider-factory.md`
for what each conformance check means before arguing with one.

Work in a HAR slot (`har-wt` skill). One provider per branch and PR.

## 1. Evidence first — never code from memory

Hook protocols change monthly and many hosts ship two at once. Before writing
code, gather the contract from **primary sources only** (official docs, the
host's source at a pinned release tag) and record it in
`docs/providers/<id>.md` (the scaffold creates the template). Delegate the
reading to a research subagent; brief it to quote types/payloads verbatim with
URLs + tags and to mark anything unproven **UNCONFIRMED**. Ask it explicitly:

- the latest released version(s) — and whether more than one product line or
  "harness" is current (both opencode V1/V2 and VS Code's Local/Copilot
  harnesses had this);
- how a hook is invoked: command hook (JSON on stdin), in-process plugin, or
  only native OpenTelemetry;
- the exact event names and per-event payload fields; stdout / exit-code
  contract (what blocks the host?);
- what distinguishes this host's payload from Claude Code-compatible ones;
- model id, token usage (delta vs cumulative, cache read/write split), cost;
- stable ids per callback (tool-call id, turn id) for delivery dedup.

## 2. Pick the integration shape

| Host offers | Do this |
| --- | --- |
| Command hooks with JSON stdin | Adapter parses the host's payload directly. Registration planner writes the host's hook file. |
| Command hooks whose payload lacks the event name | The registered command names it with `otel-hook run --event <name>`, which reaches the adapter as `eventHint`; never guess it from field shapes. Kit samples carry `eventHint` (name fixtures `<event>--<case>.json`). Reference: `github-copilot`. |
| In-process plugins only (no command hooks) | Ship a tiny bridge plugin under `integrations/<id>/` that forwards a **versioned envelope** to `otel-hook run --provider <id>` on stdin, fire-and-forget. The adapter's contract is that envelope (a literal `bridge` id makes detection unambiguous); document which host types each field is copied from, and test the bridge against fakes of the host API with its output replayed through the adapter. Reference: `integrations/opencode/`. |
| Native OpenTelemetry only | Usually *don't* add an adapter; document the host's OTel settings in the README instead. |

A host that also has native OTel (opencode, Copilot) still benefits from hooks
for worktree/attribution; say in the evidence doc what each path covers.

## 3. Scaffold and fill in

```bash
npm run provider:scaffold -- --id <id> --title "<Agent>" \
  [--event-field <field naming the event>] [--session-field <session id field>]
```

Then, following the checklist it prints:

1. Replace the placeholder events in `src/providers/<id>/payload.ts` with the
   evidenced schemas. Unknown keys must pass through (additive fields degrade
   safely). Paths are accepted, never propagated.
2. Map events in `adapter.ts`. Never fabricate: no invented model id, session
   start, or usage. A callback with nothing honest to emit returns `ignored`
   with a reason. Content goes only through `context.privacy.describe*`.
3. `delivery.ts`: claim an identity only from fields that survive redelivery;
   document a gap for every other event.
4. One contract fixture per event under `fixtures/contracts/<id>/`, each with a
   `.provenance.json` (`npm run fixtures:validate -- --fix` after review).
   Synthetic values only; `/workspace/...` paths; no real transcripts.
5. Register: descriptor in `src/providers/defaults.ts` (keep `experimental`
   with `promotionGates` for every UNCONFIRMED item), kit in
   `tests/providers/conformance/kits.ts`, registration support in
   `src/install/support.ts`, stable exports in `src/providers/adapters.ts`, and
   the hand-written expected lists (explicit on purpose, so a new id is a
   reviewed change) in `tests/public-api.test.ts`,
   `tests/providers/defaults.test.ts`, `tests/e2e/cli.test.ts`, and
   `tests/integration/hook-runtime.test.ts`.
6. Provider-specific behaviour (usage mapping, registration document merge,
   bridge envelope) gets its own tests in `tests/providers/<id>/`.

## 4. Verify

```bash
npm run provider:verify -- <id>   # fast loop
har env verify <slot> --full      # before commit
```

Conformance failures are findings, not obstacles. In particular:

- **"is never attributed to another provider"** — the payload is
  indistinguishable from another host's without `--provider`. Find a real
  discriminator; only if the protocol genuinely has none, declare it in the
  kit's `sharesProtocolWith` and say so in the evidence doc.
- **"exercises every hook event"** — add a fixture, or list the event in
  `uncoveredEvents` with the reason.
- **privacy probe** — the probe must be an end edge carrying content, with the
  secret in that content.

Do not weaken a conformance check to get a provider through. If a check is
wrong for every provider, change it in its own commit and say why in the PR.

## 5. PR

Title `feat(<id>): …` (minor release). Body: evidence summary with source
links and the version observed, integration shape, what is UNCONFIRMED (=
promotion gates), and the `provider:verify` result.
