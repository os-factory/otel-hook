/**
 * Per-request attribution of Claude Code generations (Wave 2): each model
 * request read from the transcript is attributed by its own tool calls
 * (`request-tools`), then its agent's place (`agent-place`), then the session's
 * directory, its context, or — for a subagent — its parent's.
 *
 * Synthetic repositories with declared worktree contexts, synthetic transcripts
 * and payloads; nothing is copied from a real session.
 */
import { appendFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { resourceFromAttributes } from "@opentelemetry/resources";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { CanonicalEvent } from "../../src/model/events.js";
import { createClaudeCodeAdapter } from "../../src/providers/claude/index.js";
import { createClaudeTranscriptUsageEnricher } from "../../src/providers/claude/transcript.js";
import { createFilesystemWorktreeLocator } from "../../src/runtime/git-worktree.js";
import type {
  SessionContextReader,
  SessionContextSegment,
} from "../../src/runtime/ports.js";
import { canonicalEventsToLogRecords } from "../../src/telemetry/log-records.js";
import { canonicalEventsToReadableSpans } from "../../src/telemetry/semconv.js";
import { createTestHook } from "../../src/testing/index.js";

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const at = (secondsBeforeNow: number): number => NOW - secondsBeforeNow * 1_000;

const ATTEMPT_A = {
  "factory.work_unit.id": "wu-a",
  "factory.attempt.id": "attempt-a",
  "factory.slot.id": "1",
};
const ATTEMPT_B = {
  "factory.work_unit.id": "wu-b",
  "factory.attempt.id": "attempt-b",
  "factory.slot.id": "2",
};
const ATTEMPT_S = {
  "factory.work_unit.id": "wu-s",
  "factory.attempt.id": "attempt-session",
};

let root = "";
let main = "";
let slotA = "";
let slotB = "";

beforeAll(async () => {
  root = await mkdtemp(
    path.join(tmpdir(), "otel-hook-generation-attribution-"),
  );
  main = path.join(root, "app");
  slotA = path.join(root, "app-slot-a");
  slotB = path.join(root, "app-slot-b");
  const common = path.join(main, ".git");
  await mkdir(path.join(main, "src"), { recursive: true });
  await mkdir(common, { recursive: true });
  await writeFile(path.join(common, "HEAD"), "ref: refs/heads/main\n");
  for (const [worktree, name, attributes] of [
    [slotA, "slot-a", ATTEMPT_A],
    [slotB, "slot-b", ATTEMPT_B],
  ] as const) {
    const gitDir = path.join(common, "worktrees", name);
    await mkdir(gitDir, { recursive: true });
    await mkdir(path.join(worktree, "src"), { recursive: true });
    await writeFile(path.join(worktree, ".git"), `gitdir: ${gitDir}\n`);
    await writeFile(path.join(gitDir, "HEAD"), `ref: refs/heads/${name}\n`);
    await writeFile(path.join(gitDir, "commondir"), "../..\n");
    await writeFile(
      path.join(gitDir, "work-context.json"),
      JSON.stringify({ version: 1, scope: "worktree", attributes }),
    );
  }
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

type Tool = { readonly name: string; readonly file: string };

let requestCounter = 0;
/** One assistant record of one request: its usage and the tool calls it made. */
const request = (
  secondsBeforeNow: number,
  tools: readonly Tool[],
  thread: {
    readonly sessionId: string;
    readonly agentId?: string;
    readonly cwd: string;
  },
): string => {
  requestCounter += 1;
  return JSON.stringify({
    type: "assistant",
    isSidechain: thread.agentId !== undefined,
    ...(thread.agentId === undefined ? {} : { agentId: thread.agentId }),
    sessionId: thread.sessionId,
    cwd: thread.cwd,
    timestamp: new Date(at(secondsBeforeNow)).toISOString(),
    requestId: `req_${String(requestCounter)}`,
    message: {
      id: `msg_${String(requestCounter)}`,
      role: "assistant",
      model: "claude-synthetic-model",
      usage: { input_tokens: 10, output_tokens: 1 },
      content: [
        { type: "thinking", thinking: "synthetic" },
        ...tools.map((tool, index) => ({
          type: "tool_use",
          id: `toolu_${String(requestCounter)}_${String(index)}`,
          name: tool.name,
          input: {
            file_path: tool.file,
            content: "synthetic body that must never be exported",
          },
        })),
      ],
    },
  });
};

/** The session's segments; a subagent has its own only when listed. */
const reader = (
  segments: readonly SessionContextSegment[] | undefined,
  subagents: Readonly<Record<string, readonly SessionContextSegment[]>> = {},
): SessionContextReader => ({
  read: (request) =>
    Promise.resolve(request.subagentId === undefined ? segments : subagents[request.subagentId]),
});

const harnessFor = (
  segments?: readonly SessionContextSegment[],
  subagents?: Readonly<Record<string, readonly SessionContextSegment[]>>,
) =>
  createTestHook({
    adapters: [createClaudeCodeAdapter()],
    startMillis: NOW,
    worktreeLocator: createFilesystemWorktreeLocator(),
    targetResolutionBudgetMillis: 2_000,
    payloadEnrichers: [createClaudeTranscriptUsageEnricher()],
    sessionContext: reader(segments, subagents),
  });

const newTranscript = async (name: string): Promise<string> => {
  const file = path.join(root, `${name}.jsonl`);
  await writeFile(file, "");
  return file;
};

type Harness = ReturnType<typeof harnessFor>;

const ingest = async (
  harness: Harness,
  payload: Record<string, unknown>,
): Promise<void> => {
  const outcome = await harness.hook.ingest({
    transport: "hook-stdin",
    providerHint: "claude-code",
    payload,
  });
  expect(outcome.attribution).toBe("attributed");
};

/** The request generations (those with usage), in the order they ran. */
const requestGenerations = (events: readonly CanonicalEvent[]) =>
  events
    .filter(
      (event): event is Extract<CanonicalEvent, { type: "generation.end" }> =>
        event.type === "generation.end",
    )
    .filter((event) => event.usage !== undefined)
    .sort((a, b) => a.occurredAt - b.occurredAt);

const attemptOf = (event: CanonicalEvent | undefined): unknown =>
  event?.contextAttributes?.["factory.attempt.id"];

describe("generation attribution per model request", () => {
  it("an orchestrator's main thread follows the slot each request works in", async () => {
    const harness = harnessFor();
    const transcript = await newTranscript("orchestrator");
    const base = {
      session_id: "ses-orch",
      transcript_path: transcript,
      cwd: main,
    };
    const thread = { sessionId: "ses-orch", cwd: main };
    await ingest(harness, {
      ...base,
      hook_event_name: "SessionStart",
      source: "startup",
    });
    await appendFile(
      transcript,
      [
        request(60, [], thread), // launches the slots: no path named
        request(
          50,
          [{ name: "Write", file: path.join(slotA, "src", "a.ts") }],
          thread,
        ),
        request(40, [], thread), // thinks about A
        request(
          30,
          [{ name: "Edit", file: path.join(slotB, "src", "b.ts") }],
          thread,
        ),
        request(20, [], thread), // thinks about B
        request(
          10,
          [{ name: "Read", file: path.join(slotA, "src", "a.ts") }],
          thread,
        ), // a read of A
        request(5, [], thread), // still B: reads never move the place
      ].join("\n") + "\n",
    );
    await ingest(harness, {
      ...base,
      hook_event_name: "Stop",
      prompt_id: "prompt-orch-1",
    });

    const generations = requestGenerations(harness.sink.events());
    expect(generations.map((event) => event.attributionSource)).toEqual([
      undefined,
      "request-tools",
      "agent-place",
      "request-tools",
      "agent-place",
      "request-tools",
      "agent-place",
    ]);
    expect(generations.map(attemptOf)).toEqual([
      undefined,
      "attempt-a",
      "attempt-a",
      "attempt-b",
      "attempt-b",
      "attempt-a",
      "attempt-b",
    ]);
    for (const generation of generations) {
      expect(generation.promptId).toBe("prompt-orch-1");
      expect(generation.subagentType).toBeUndefined();
    }

    // On the wire: the prompt id and the source, and no path anywhere.
    const { records } = canonicalEventsToLogRecords(harness.sink.events(), {
      resource: resourceFromAttributes({ "service.name": "test" }),
    });
    const generationRecords = records.filter(
      (record) => record.attributes["otelhook.generation.id"] !== undefined,
    );
    expect(generationRecords.length).toBeGreaterThan(0);
    for (const record of generationRecords) {
      expect(record.attributes["otelhook.prompt.id"]).toBe("prompt-orch-1");
      expect(record.attributes["otelhook.attribution.source"]).toBeDefined();
    }
    for (const record of records) {
      for (const value of Object.values(record.attributes)) {
        expect(String(value)).not.toContain(root);
        expect(String(value)).not.toContain("must never be exported");
      }
    }
  });

  const subagentStop = (
    sessionId: string,
    transcript: string,
    agentTranscript: string,
    extra: Record<string, unknown> = {},
  ) => ({
    hook_event_name: "SubagentStop",
    session_id: sessionId,
    transcript_path: transcript,
    cwd: main,
    agent_id: "subagent-1",
    agent_type: "general-purpose",
    agent_transcript_path: agentTranscript,
    prompt_id: "prompt-parent-1",
    ...extra,
  });

  it("a subagent that only writes in slot A is attributed to A on every request, thinking included", async () => {
    const harness = harnessFor([{ from: 0, to: null, attributes: ATTEMPT_S }]);
    const transcript = await newTranscript("parent-1");
    const agentTranscript = await newTranscript("agent-1");
    const thread = {
      sessionId: "ses-parent-1",
      agentId: "subagent-1",
      cwd: main,
    };
    await appendFile(
      agentTranscript,
      [
        request(50, [], thread), // thinks before its first write
        request(
          40,
          [{ name: "Write", file: path.join(slotA, "src", "new.ts") }],
          thread,
        ),
        request(30, [], thread),
      ].join("\n") + "\n",
    );
    await ingest(
      harness,
      subagentStop("ses-parent-1", transcript, agentTranscript),
    );
    const generations = requestGenerations(harness.sink.events());
    expect(generations.map(attemptOf)).toEqual([
      "attempt-a",
      "attempt-a",
      "attempt-a",
    ]);
    expect(generations.map((event) => event.attributionSource)).toEqual([
      "agent-place",
      "request-tools",
      "agent-place",
    ]);
    for (const generation of generations) {
      expect(generation.subagentId).toBe("subagent-1");
      expect(generation.subagentType).toBe("general-purpose");
    }

    // A continued stop in a later invocation: its pure-thinking request keeps
    // the place persisted beside the transcript cursor.
    await appendFile(agentTranscript, request(20, [], thread) + "\n");
    const before = harness.sink.events().length;
    await ingest(
      harness,
      subagentStop("ses-parent-1", transcript, agentTranscript, {
        stop_hook_active: true,
      }),
    );
    const later = requestGenerations(harness.sink.events().slice(before));
    expect(later).toHaveLength(1);
    expect(later[0]?.attributionSource).toBe("agent-place");
    expect(attemptOf(later[0])).toBe("attempt-a");
  });

  it("a subagent that reads slot B then writes slot A: only the read request is B", async () => {
    const harness = harnessFor();
    const transcript = await newTranscript("parent-2");
    const agentTranscript = await newTranscript("agent-2");
    const thread = {
      sessionId: "ses-parent-2",
      agentId: "subagent-1",
      cwd: main,
    };
    await appendFile(
      agentTranscript,
      [
        request(
          50,
          [{ name: "Read", file: path.join(slotB, "src", "b.ts") }],
          thread,
        ),
        request(40, [], thread), // a read set no place: takes A, its first write
        request(
          30,
          [{ name: "Edit", file: path.join(slotA, "src", "a.ts") }],
          thread,
        ),
        request(20, [], thread),
      ].join("\n") + "\n",
    );
    await ingest(
      harness,
      subagentStop("ses-parent-2", transcript, agentTranscript),
    );
    const generations = requestGenerations(harness.sink.events());
    expect(generations.map(attemptOf)).toEqual([
      "attempt-b",
      "attempt-a",
      "attempt-a",
      "attempt-a",
    ]);
    expect(generations.map((event) => event.attributionSource)).toEqual([
      "request-tools",
      "agent-place",
      "request-tools",
      "agent-place",
    ]);
  });

  it("a request whose tool calls land in two worktrees falls through to the session context", async () => {
    const harness = harnessFor([{ from: 0, to: null, attributes: ATTEMPT_S }]);
    const transcript = await newTranscript("split");
    const base = {
      session_id: "ses-split",
      transcript_path: transcript,
      cwd: main,
    };
    const thread = { sessionId: "ses-split", cwd: main };
    await ingest(harness, {
      ...base,
      hook_event_name: "SessionStart",
      source: "startup",
    });
    await appendFile(
      transcript,
      request(
        30,
        [
          { name: "Read", file: path.join(slotA, "src", "a.ts") },
          { name: "Read", file: path.join(slotB, "src", "b.ts") },
        ],
        thread,
      ) + "\n",
    );
    await ingest(harness, {
      ...base,
      hook_event_name: "Stop",
      prompt_id: "prompt-split",
    });
    const [generation] = requestGenerations(harness.sink.events());
    expect(generation?.attributionSource).toBe("session-context");
    expect(attemptOf(generation)).toBe("attempt-session");
  });

  it("a request made before the turn's segment opened takes that segment", async () => {
    // The prompt that created the work ran before the harness wrote the context.
    const harness = harnessFor([
      { from: at(30), to: null, attributes: ATTEMPT_S },
    ]);
    const transcript = await newTranscript("mid-turn");
    const base = {
      session_id: "ses-mid",
      transcript_path: transcript,
      cwd: main,
    };
    const thread = { sessionId: "ses-mid", cwd: main };
    await ingest(harness, {
      ...base,
      hook_event_name: "SessionStart",
      source: "startup",
    });
    await ingest(harness, {
      ...base,
      hook_event_name: "UserPromptSubmit",
      prompt_id: "prompt-mid",
      prompt: "start the work",
    });
    await appendFile(
      transcript,
      [request(60, [], thread), request(10, [], thread)].join("\n") + "\n",
    );
    await ingest(harness, {
      ...base,
      hook_event_name: "Stop",
      prompt_id: "prompt-mid",
    });
    const generations = requestGenerations(harness.sink.events());
    expect(generations).toHaveLength(2);
    for (const generation of generations) {
      expect(generation.attributionSource).toBe("session-context");
      expect(attemptOf(generation)).toBe("attempt-session");
    }

    // The prompt record names the same prompt id as the turn's generations, so
    // a receiver can join it to the work they were attributed to.
    const { records } = canonicalEventsToLogRecords(harness.sink.events(), {
      resource: resourceFromAttributes({ "service.name": "test" }),
    });
    const prompts = records.filter(
      (record) => record.attributes["otelhook.event.type"] === "prompt.submitted",
    );
    expect(prompts).toHaveLength(1);
    expect(prompts[0]?.attributes["otelhook.prompt.id"]).toBe("prompt-mid");
    const generationRecords = records.filter(
      (record) => record.attributes["otelhook.generation.id"] !== undefined,
    );
    expect(generationRecords.length).toBeGreaterThan(0);
    for (const record of generationRecords) {
      expect(record.attributes["otelhook.prompt.id"]).toBe("prompt-mid");
    }
  });

  it("a subagent with nothing of its own takes its parent session's answer", async () => {
    const harness = harnessFor([{ from: 0, to: null, attributes: ATTEMPT_S }]);
    const transcript = await newTranscript("parent-3");
    const agentTranscript = await newTranscript("agent-3");
    const thread = {
      sessionId: "ses-parent-3",
      agentId: "subagent-1",
      cwd: main,
    };
    await appendFile(agentTranscript, request(30, [], thread) + "\n");
    await ingest(
      harness,
      subagentStop("ses-parent-3", transcript, agentTranscript),
    );
    const [generation] = requestGenerations(harness.sink.events());
    expect(generation?.attributionSource).toBe("parent");
    expect(attemptOf(generation)).toBe("attempt-session");
  });

  it("a subagent with a context of its own (it launched a slot) takes it, not its parent's", async () => {
    const harness = harnessFor([{ from: 0, to: null, attributes: ATTEMPT_S }], {
      "subagent-1": [{ from: 0, to: null, attributes: ATTEMPT_B }],
    });
    const transcript = await newTranscript("parent-own");
    const agentTranscript = await newTranscript("agent-own");
    const thread = { sessionId: "ses-parent-own", agentId: "subagent-1", cwd: main };
    // Shell-only work: no file tool calls to place the requests by.
    await appendFile(agentTranscript, request(30, [], thread) + "\n");
    await ingest(harness, subagentStop("ses-parent-own", transcript, agentTranscript));
    const [generation] = requestGenerations(harness.sink.events());
    expect(generation?.subagentId).toBe("subagent-1");
    expect(generation?.attributionSource).toBe("session-context");
    expect(attemptOf(generation)).toBe("attempt-b");
  });

  it("a background subagent with its own session, started inside a slot, takes the slot", async () => {
    const harness = harnessFor();
    const transcript = await newTranscript("background");
    const base = {
      session_id: "ses-background",
      transcript_path: transcript,
      cwd: slotA,
    };
    const thread = { sessionId: "ses-background", cwd: slotA };
    await ingest(harness, {
      ...base,
      hook_event_name: "SessionStart",
      source: "startup",
    });
    await appendFile(
      transcript,
      [request(30, [], thread), request(20, [], thread)].join("\n") + "\n",
    );
    await ingest(harness, {
      ...base,
      hook_event_name: "Stop",
      prompt_id: "prompt-bg",
    });
    const generations = requestGenerations(harness.sink.events());
    expect(generations).toHaveLength(2);
    for (const generation of generations) {
      expect(generation.attributionSource).toBe("session-home");
      expect(attemptOf(generation)).toBe("attempt-a");
    }
  });

  it("every record of a turn-level generation carries one answer: the segment in force when the turn ends", async () => {
    // The session launched slot A (segment A), then a second slot, which moved
    // it to its own orchestration attempt (segment AUTO) before the turn ended.
    const ATTEMPT_AUTO = { "factory.work_unit.id": "wu-auto", "factory.attempt.id": "attempt-auto" };
    const harness = harnessFor([
      { from: at(50), to: at(20), attributes: ATTEMPT_A },
      { from: at(20), to: null, attributes: ATTEMPT_AUTO },
    ]);
    const transcript = await newTranscript("orchestrator-auto");
    const base = { session_id: "ses-auto", transcript_path: transcript, cwd: main };
    const thread = { sessionId: "ses-auto", cwd: main };
    await ingest(harness, { ...base, hook_event_name: "SessionStart", source: "startup" });
    await appendFile(transcript, [request(55, [], thread), request(10, [], thread)].join("\n") + "\n");
    await ingest(harness, { ...base, hook_event_name: "Stop", prompt_id: "prompt-auto" });

    const events = harness.sink.events();
    const turnEnd = events.find((event) => event.type === "generation.end" && event.usage === undefined);
    const turnId = turnEnd?.type === "generation.end" ? turnEnd.generationId : undefined;
    const turnEdges = events.filter(
      (event) => (event.type === "generation.start" || event.type === "generation.end") && event.generationId === turnId,
    );
    expect(turnEdges.map((event) => event.type).sort()).toEqual(["generation.end", "generation.start"]);
    for (const edge of turnEdges) {
      expect(attemptOf(edge)).toBe("attempt-auto");
      expect(edge.attributionSource).toBe("session-context");
    }
    const { records } = canonicalEventsToLogRecords(turnEdges, {
      resource: resourceFromAttributes({ "service.name": "test" }),
    });
    expect(new Set(records.map((record) => record.attributes["factory.attempt.id"]))).toEqual(new Set(["attempt-auto"]));
    const spans = canonicalEventsToReadableSpans(turnEdges, {
      resource: resourceFromAttributes({ "service.name": "test" }),
    });
    expect(spans.map((span) => span.attributes["factory.attempt.id"])).toEqual(["attempt-auto"]);

    // Request generations are unchanged: each resolved at its own end, every edge alike.
    const requests = requestGenerations(events);
    expect(requests.map(attemptOf)).toEqual(["attempt-a", "attempt-auto"]);
    for (const generation of requests) {
      const start = events.find(
        (event) => event.type === "generation.start" && event.generationId === generation.generationId,
      );
      expect(start?.contextAttributes).toEqual(generation.contextAttributes);
    }
  });
});
