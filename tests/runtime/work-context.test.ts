/**
 * Worktree context (docs/session-context.md, "Worktree context"): the
 * `work-context.json` file a harness writes into a worktree's git dir, the
 * locator's bounded read of it, the precedence between it and the session
 * context, and what lands on exported records.
 *
 * Every path, id and attribute here is synthetic.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { resourceFromAttributes } from "@opentelemetry/resources";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { parseCanonicalEvent, type CanonicalEvent } from "../../src/model/events.js";
import { sessionIdSchema } from "../../src/model/primitives.js";
import { CANONICAL_SCHEMA_VERSION } from "../../src/model/version.js";
import { createClaudeCodeAdapter } from "../../src/providers/claude/index.js";
import { createFilesystemWorktreeLocator } from "../../src/runtime/git-worktree.js";
import type {
  SessionContextReader,
  SessionContextSegment,
} from "../../src/runtime/ports.js";
import {
  MAX_WORK_CONTEXT_BYTES,
  mergeAttributionLayers,
  parseWorkContextFile,
} from "../../src/runtime/work-context.js";
import {
  agreedContextAttributes,
  resourceWithContext,
} from "../../src/telemetry/exporter-resource.js";
import { attributionSourceOf } from "../../src/telemetry/export-identity.js";
import { canonicalEventsToLogRecords } from "../../src/telemetry/log-records.js";
import { canonicalEventsToReadableSpans } from "../../src/telemetry/semconv.js";
import { createTestHook, createTestIdentity } from "../../src/testing/index.js";

const SLOT_ATTEMPT = {
  "factory.work_unit.id": "wu-slot",
  "factory.work_unit.source": "tracker",
  "factory.attempt.id": "attempt-slot",
  "factory.slot.id": "3",
  "vcs.repository.url.full": "https://example.test/acme/app",
};
const SESSION_ATTEMPT = {
  "factory.work_unit.id": "wu-session",
  "factory.attempt.id": "attempt-session",
  "factory.slot.id": "1",
  "vcs.ref.head.name": "session-branch",
};

const worktreeFile = (
  attributes: Record<string, unknown>,
  extra: Record<string, unknown> = {},
) =>
  JSON.stringify({
    version: 1,
    scope: "worktree",
    writtenAt: "2026-12-01T10:00:00.000Z",
    attributes,
    ...extra,
  });
const repositoryFile = (attributes: Record<string, unknown>) =>
  JSON.stringify({
    version: 1,
    scope: "repository",
    writtenAt: "2026-12-01T10:00:00.000Z",
    attributes,
  });

describe("parseWorkContextFile", () => {
  it("keeps screened attributes of a version 1 worktree file, minus the branch", () => {
    expect(
      parseWorkContextFile({
        version: 1,
        scope: "worktree",
        unknownTopLevel: true,
        attributes: {
          ...SLOT_ATTEMPT,
          "vcs.ref.head.name": "branch-is-git's-to-say",
          "factory.local.work_dir": "/home/dev/wt",
          "otelhook.attribution.source": "forged",
          "session.id": "forged",
          nested: { no: true },
        },
      }),
    ).toEqual({ scope: "worktree", attributes: SLOT_ATTEMPT });
  });

  it("keeps only the repository url of a repository-scope file", () => {
    expect(
      parseWorkContextFile({
        version: 1,
        scope: "repository",
        attributes: {
          "vcs.repository.url.full": "https://example.test/acme/app",
          "factory.attempt.id": "sneaky",
        },
      }),
    ).toEqual({
      scope: "repository",
      attributes: {
        "vcs.repository.url.full": "https://example.test/acme/app",
      },
    });
  });

  it("is absent for a wrong version, a missing scope, or nothing usable", () => {
    expect(
      parseWorkContextFile({
        version: 2,
        scope: "worktree",
        attributes: SLOT_ATTEMPT,
      }),
    ).toBeUndefined();
    expect(
      parseWorkContextFile({ version: 1, attributes: SLOT_ATTEMPT }),
    ).toBeUndefined();
    expect(
      parseWorkContextFile({
        version: 1,
        scope: "worktree",
        attributes: { "factory.local.x": "y" },
      }),
    ).toBeUndefined();
    expect(parseWorkContextFile("not an object")).toBeUndefined();
  });
});

describe("mergeAttributionLayers", () => {
  it("lets the first layer that declares work win every factory key, and drops later declarations whole", () => {
    const merged = mergeAttributionLayers([
      {
        source: "tool-target",
        attributes: {
          "factory.slot.id": "9",
          "vcs.repository.url.full": "u-target",
        },
      },
      { source: "session-home", attributes: SLOT_ATTEMPT },
      { source: "session-context", attributes: SESSION_ATTEMPT },
    ]);
    expect(merged.source).toBe("session-home");
    expect(merged.attributes).toEqual({
      ...SLOT_ATTEMPT,
      // Fill-in from a more specific layer that declares nothing.
      "vcs.repository.url.full": "u-target",
    });
    // Nothing of the other attempt leaks in, not even its branch.
    expect(merged.attributes["vcs.ref.head.name"]).toBeUndefined();
  });

  it("fills in from every layer when none declares work, naming the first contributor", () => {
    expect(
      mergeAttributionLayers([
        {
          source: "tool-target",
          attributes: { "vcs.repository.url.full": "u" },
        },
        { source: "session-context", attributes: { "factory.slot.id": "2" } },
      ]),
    ).toEqual({
      source: "tool-target",
      attributes: { "vcs.repository.url.full": "u", "factory.slot.id": "2" },
    });
    expect(mergeAttributionLayers([])).toEqual({ attributes: {} });
  });
});

describe("attribution on exported records", () => {
  const identity = createTestIdentity({ sessionId: sessionIdSchema.parse("ses-1") });
  let sequence = 0;
  const build = (fields: Record<string, unknown>): CanonicalEvent =>
    parseCanonicalEvent({
      schemaVersion: CANONICAL_SCHEMA_VERSION,
      invocationId: identity.invocationId,
      sessionId: identity.sessionId,
      provenance: identity.provenance,
      workspace: identity.workspace,
      extensions: {},
      eventId: `e${String((sequence += 1))}`,
      sequence,
      occurredAt: 1_700_000_000_000,
      type: "prompt.submitted",
      promptSource: "user",
      ...fields,
    });
  const declaringResource = resourceFromAttributes({
    "service.name": "test",
    "factory.attempt.id": "attempt-env",
    "factory.slot.id": "env-slot",
  });

  it("says where the work came from on spans and log records", () => {
    const event = build({
      contextAttributes: SLOT_ATTEMPT,
      attributionSource: "tool-target",
    });
    const [span] = canonicalEventsToReadableSpans([event], {
      resource: declaringResource,
    });
    const { records } = canonicalEventsToLogRecords([event], {
      resource: declaringResource,
    });
    for (const attributes of [
      span?.attributes,
      ...records.map((record) => record.attributes),
    ]) {
      expect(attributes?.["otelhook.attribution.source"]).toBe("tool-target");
      expect(attributes?.["factory.attempt.id"]).toBe("attempt-slot");
      expect(attributes?.["factory.slot.id"]).toBe("3");
    }
  });

  it("replaces the Resource's whole factory set under a context that declares work", () => {
    const resource = resourceFromAttributes({
      "service.name": "test",
      "factory.attempt.id": "attempt-env",
      "factory.work_unit.id": "wu-env",
      "factory.parent_work_unit.id": "wu-env-parent",
      "vcs.repository.url.full": "u-env",
    });
    const event = build({
      contextAttributes: { "factory.attempt.id": "attempt-slot", "factory.slot.id": "3" },
      attributionSource: "session-home",
    });
    const [span] = canonicalEventsToReadableSpans([event], { resource });
    const { records } = canonicalEventsToLogRecords([event], { resource });
    for (const attributes of [span?.attributes, ...records.map((record) => record.attributes)]) {
      const factory = Object.keys(attributes ?? {}).filter((key) => key.startsWith("factory."));
      expect(factory.sort()).toEqual(["factory.attempt.id", "factory.slot.id"]);
      expect(attributes?.["factory.attempt.id"]).toBe("attempt-slot");
      // Non-factory Resource keys stay.
      expect(attributes?.["vcs.repository.url.full"]).toBe("u-env");
    }
    const rewritten = resourceWithContext(resource, agreedContextAttributes([event]));
    expect(rewritten.attributes["factory.attempt.id"]).toBe("attempt-slot");
    expect(rewritten.attributes["factory.work_unit.id"]).toBeUndefined();
    expect(rewritten.attributes["factory.parent_work_unit.id"]).toBeUndefined();
    expect(rewritten.attributes["vcs.repository.url.full"]).toBe("u-env");
  });

  it("keeps the Resource's work under a context that declares none, and names the Resource", () => {
    const event = build({
      contextAttributes: {
        "factory.slot.id": "ctx-slot",
        "vcs.repository.url.full": "u",
      },
      attributionSource: "session-home",
    });
    expect(attributionSourceOf(event, declaringResource)).toBe("resource");
    const [span] = canonicalEventsToReadableSpans([event], {
      resource: declaringResource,
    });
    expect(span?.attributes["factory.slot.id"]).toBe("env-slot");
    expect(span?.attributes["vcs.repository.url.full"]).toBe("u");
    const rewritten = resourceWithContext(
      declaringResource,
      agreedContextAttributes([event]),
    );
    expect(rewritten.attributes["factory.slot.id"]).toBe("env-slot");
  });

  it("is resource with only the Resource, and none with nothing", () => {
    expect(attributionSourceOf(build({}), declaringResource)).toBe("resource");
    expect(
      attributionSourceOf(
        build({}),
        resourceFromAttributes({ "service.name": "test" }),
      ),
    ).toBe("none");
  });
});

/**
 * A repository with its main checkout and two linked worktrees ("slots"), laid
 * out as `git worktree add` leaves them, plus a session context reader.
 */
describe("the core attribution step, end to end through a Claude Code hook", () => {
  let root = "";
  let main = "";
  let slotA = "";
  let slotB = "";
  let mainGitDir = "";
  let slotAGitDir = "";
  let slotBGitDir = "";

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), "otel-hook-work-context-"));
    main = path.join(root, "app");
    slotA = path.join(root, "app-slot-a");
    slotB = path.join(root, "app-slot-b");
    mainGitDir = path.join(main, ".git");
    slotAGitDir = path.join(mainGitDir, "worktrees", "slot-a");
    slotBGitDir = path.join(mainGitDir, "worktrees", "slot-b");
    for (const directory of [
      slotAGitDir,
      slotBGitDir,
      path.join(main, "src"),
      path.join(slotA, "src"),
      path.join(slotB, "src"),
    ]) {
      await mkdir(directory, { recursive: true });
    }
    await writeFile(path.join(mainGitDir, "HEAD"), "ref: refs/heads/main\n");
    for (const [worktree, gitDir, branch] of [
      [slotA, slotAGitDir, "slot-a-branch"],
      [slotB, slotBGitDir, "slot-b-branch"],
    ] as const) {
      await writeFile(path.join(worktree, ".git"), `gitdir: ${gitDir}\n`);
      await writeFile(path.join(gitDir, "HEAD"), `ref: refs/heads/${branch}\n`);
      await writeFile(path.join(gitDir, "commondir"), "../..\n");
    }
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  beforeEach(async () => {
    for (const gitDir of [mainGitDir, slotAGitDir, slotBGitDir]) {
      await rm(path.join(gitDir, "work-context.json"), { force: true });
    }
  });

  const reader = (
    segments: readonly SessionContextSegment[] | undefined,
  ): SessionContextReader => ({
    read: () => Promise.resolve(segments),
  });
  const sessionInForce = [{ from: 0, to: null, attributes: SESSION_ATTEMPT }];

  const run = async (options: {
    readonly segments?: readonly SessionContextSegment[];
    readonly payloads: readonly Record<string, unknown>[];
  }) => {
    const harness = createTestHook({
      adapters: [createClaudeCodeAdapter()],
      // A fresh locator per run: no probe cached from a previous file state.
      worktreeLocator: createFilesystemWorktreeLocator(),
      targetResolutionBudgetMillis: 2_000,
      sessionContext: reader(options.segments),
    });
    for (const payload of options.payloads) {
      const outcome = await harness.hook.ingest({
        transport: "hook-stdin",
        providerHint: "claude-code",
        payload,
      });
      expect(outcome.attribution).toBe("attributed");
    }
    return harness.sink.events();
  };

  const common = (cwd: string, extra: Record<string, unknown> = {}) => ({
    session_id: "ses-work-1",
    transcript_path: path.join(root, "transcript.jsonl"),
    cwd,
    ...extra,
  });
  const editInto = (
    cwd: string,
    file: string,
    extra: Record<string, unknown> = {},
  ) => ({
    ...common(cwd, extra),
    hook_event_name: "PreToolUse",
    tool_name: "Edit",
    tool_use_id: `toolu_${path.basename(file).replace(/\W/g, "_")}`,
    tool_input: { file_path: file, old_string: "a", new_string: "b" },
  });
  const stop = (cwd: string) => ({
    ...common(cwd),
    hook_event_name: "Stop",
    prompt_id: "prompt-1",
    usage: {
      input_tokens: 10,
      output_tokens: 2,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  });
  const ofType = (
    events: readonly CanonicalEvent[],
    type: CanonicalEvent["type"],
  ) => events.filter((event) => event.type === type);

  it("a tool call into a declared slot takes that slot's work over a session context naming another attempt", async () => {
    await writeFile(
      path.join(slotBGitDir, "work-context.json"),
      worktreeFile(SLOT_ATTEMPT),
    );
    const events = await run({
      segments: sessionInForce,
      payloads: [editInto(main, path.join(slotB, "src", "a.ts")), stop(main)],
    });
    const [tool] = ofType(events, "tool.start");
    expect(tool?.attributionSource).toBe("tool-target");
    expect(tool?.contextAttributes).toEqual(SLOT_ATTEMPT);
    // The generation has no tool linkage yet: the session context still names it.
    for (const generation of ofType(events, "generation.end")) {
      expect(generation.attributionSource).toBe("session-context");
      expect(generation.contextAttributes).toEqual(SESSION_ATTEMPT);
    }
    // On the wire, the slot's branch comes from git, not from either context.
    const { records } = canonicalEventsToLogRecords(tool === undefined ? [] : [tool], {
      resource: resourceFromAttributes({ "service.name": "test" }),
    });
    expect(records.length).toBeGreaterThan(0);
    for (const record of records) {
      expect(record.attributes["otelhook.attribution.source"]).toBe("tool-target");
      expect(record.attributes["factory.attempt.id"]).toBe("attempt-slot");
      expect(record.attributes["vcs.ref.head.name"]).toBe("slot-b-branch");
    }
  });

  it("a session started inside a slot, with no session context, takes the slot's work on every record", async () => {
    await writeFile(
      path.join(slotAGitDir, "work-context.json"),
      worktreeFile(SLOT_ATTEMPT),
    );
    const events = await run({
      payloads: [
        {
          ...common(slotA),
          hook_event_name: "SessionStart",
          source: "startup",
        },
        {
          ...common(slotA),
          hook_event_name: "UserPromptSubmit",
          prompt: "do it",
        },
        editInto(slotA, path.join(slotA, "src", "b.ts")),
        stop(slotA),
      ],
    });
    const stamped = events.filter((event) =>
      [
        "session.start",
        "prompt.submitted",
        "tool.start",
        "generation.start",
        "generation.end",
      ].includes(event.type),
    );
    expect(stamped.length).toBeGreaterThanOrEqual(5);
    for (const event of stamped) {
      expect(event.contextAttributes).toEqual(SLOT_ATTEMPT);
      // The tool call's own target is the home slot; either name is correct.
      expect(event.attributionSource).toBe(
        event.type === "tool.start" ? "tool-target" : "session-home",
      );
    }
    const [start] = ofType(events, "session.start");
    expect(
      start?.type === "session.start" ? start.startSource : undefined,
    ).toBe("startup");
    const { records } = canonicalEventsToLogRecords(start === undefined ? [] : [start], {
      resource: resourceFromAttributes({ "service.name": "test" }),
    });
    expect(records[0]?.attributes["otelhook.session.kind"]).toBe("unknown");
    expect(records[0]?.attributes["otelhook.session.source"]).toBe("startup");
  });

  it("a renamed branch changes nothing about the work", async () => {
    await writeFile(
      path.join(slotBGitDir, "work-context.json"),
      worktreeFile(SLOT_ATTEMPT),
    );
    const before = await run({
      payloads: [editInto(main, path.join(slotB, "src", "a.ts"))],
    });
    await writeFile(
      path.join(slotBGitDir, "HEAD"),
      "ref: refs/heads/renamed-branch\n",
    );
    try {
      const after = await run({
        payloads: [editInto(main, path.join(slotB, "src", "a.ts"))],
      });
      const [first] = ofType(before, "tool.start");
      const [second] = ofType(after, "tool.start");
      expect(second?.contextAttributes).toEqual(first?.contextAttributes);
      expect(second?.attributionSource).toBe("tool-target");
      expect(
        second?.type === "tool.start"
          ? second.target?.vcsBranchName
          : undefined,
      ).toBe("renamed-branch");
    } finally {
      await writeFile(
        path.join(slotBGitDir, "HEAD"),
        "ref: refs/heads/slot-b-branch\n",
      );
    }
  });

  it("a repository-scope file only fills in the repository, under the session context's work", async () => {
    await writeFile(
      path.join(mainGitDir, "work-context.json"),
      repositoryFile({
        "vcs.repository.url.full": "https://example.test/acme/app",
      }),
    );
    const withSession = await run({
      segments: sessionInForce,
      payloads: [editInto(main, path.join(slotB, "src", "a.ts"))],
    });
    const [tool] = ofType(withSession, "tool.start");
    expect(tool?.attributionSource).toBe("session-context");
    expect(tool?.contextAttributes).toEqual({
      ...SESSION_ATTEMPT,
      "vcs.repository.url.full": "https://example.test/acme/app",
    });

    const alone = await run({
      payloads: [editInto(main, path.join(slotB, "src", "a.ts"))],
    });
    const [only] = ofType(alone, "tool.start");
    expect(only?.attributionSource).toBe("tool-target");
    expect(only?.contextAttributes).toEqual({
      "vcs.repository.url.full": "https://example.test/acme/app",
    });
  });

  it("a linked worktree does not inherit the main checkout's own worktree-scope declaration", async () => {
    await writeFile(
      path.join(mainGitDir, "work-context.json"),
      worktreeFile(SLOT_ATTEMPT),
    );
    const events = await run({
      payloads: [editInto(slotB, path.join(slotB, "src", "a.ts"))],
    });
    for (const event of events) {
      expect(event.contextAttributes).toBeUndefined();
      expect(event.attributionSource).toBeUndefined();
    }
    // ...while the main checkout itself does take it.
    const inMain = await run({
      payloads: [editInto(main, path.join(main, "src", "a.ts"))],
    });
    expect(ofType(inMain, "tool.start")[0]?.contextAttributes).toEqual(
      SLOT_ATTEMPT,
    );
  });

  it("a malformed, oversized or wrong-version file is absent, and the session context applies", async () => {
    const cases = [
      "{ not json",
      worktreeFile({
        ...SLOT_ATTEMPT,
        padding: "x".repeat(MAX_WORK_CONTEXT_BYTES),
      }),
      worktreeFile(SLOT_ATTEMPT, { version: 2 }),
    ];
    for (const content of cases) {
      await writeFile(path.join(slotBGitDir, "work-context.json"), content);
      const events = await run({
        segments: sessionInForce,
        payloads: [editInto(main, path.join(slotB, "src", "a.ts"))],
      });
      const [tool] = ofType(events, "tool.start");
      expect(tool?.attributionSource).toBe("session-context");
      expect(tool?.contextAttributes).toEqual(SESSION_ATTEMPT);
    }
  });

  it("a subagent's tool call into a slot takes the slot's work, still under the parent session", async () => {
    await writeFile(
      path.join(slotBGitDir, "work-context.json"),
      worktreeFile(SLOT_ATTEMPT),
    );
    const events = await run({
      segments: sessionInForce,
      payloads: [
        editInto(main, path.join(slotB, "src", "a.ts"), {
          agent_id: "subagent-7",
          agent_type: "general-purpose",
        }),
      ],
    });
    const [tool] = ofType(events, "tool.start");
    expect(tool?.subagentId).toBe("subagent-7");
    expect(tool?.sessionId).toBe("ses-work-1");
    expect(tool?.attributionSource).toBe("tool-target");
    expect(tool?.contextAttributes).toEqual(SLOT_ATTEMPT);
  });
});
