/**
 * `providers.claudeCode.readTranscriptUsage`: the hook runtime reads each turn's
 * model requests from a byte cursor it keeps per session (issue #64), and each
 * request becomes a generation of its own, with its own usage and timing
 * (issue #82). The turn's generation carries none.
 *
 * The transcript is the synthetic contract fixture
 * fixtures/contracts/claude-code/transcript-tail-turn.json, written one record per
 * line. Its turn holds two main-thread requests (msg_contract_0001 and
 * msg_contract_0002), plus a sidechain and a `<synthetic>` record that must not
 * be counted.
 */
import { appendFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DEFAULT_CONFIG, readsClaudeTranscriptUsage, resolveConfig } from "../../../src/config/index.js";
import { parseEnvironmentConfig } from "../../../src/config/environment.js";
import type { CanonicalEvent } from "../../../src/model/events.js";
import {
  createClaudeCodeAdapter,
  createClaudeTranscriptUsageEnricher,
  readClaudeTranscriptRange,
  type ClaudeTranscriptUsageEnricherOptions,
} from "../../../src/providers/index.js";
import { createTestHook } from "../../../src/testing/index.js";
import { policyFlagsToPatch } from "../../../src/cli/context.js";
import { parseCliArgs } from "../../../src/cli/args.js";

const FIXTURE = path.resolve(
  import.meta.dirname,
  "..",
  "..",
  "..",
  "fixtures",
  "contracts",
  "claude-code",
  "transcript-tail-turn.json",
);

/** The fixture turn's two requests, summed. */
const TURN_TOTAL = {
  inputTokens: 5 + 1_000 + 200 + (3 + 118_000 + 7_400),
  cachedInputTokens: 1_000 + 118_000,
  cacheCreationInputTokens: 200 + 7_400,
  outputTokens: 20 + 412,
};
/** The first request alone. */
const FIRST_REQUEST = {
  inputTokens: 5 + 1_000 + 200,
  cachedInputTokens: 1_000,
  cacheCreationInputTokens: 200,
  outputTokens: 20,
};
/** The last request alone. */
const LAST_REQUEST = {
  inputTokens: 3 + 118_000 + 7_400,
  cachedInputTokens: 118_000,
  cacheCreationInputTokens: 7_400,
  outputTokens: 412,
};

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const tempTranscript = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), "otel-hook-claude-enricher-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, "session.jsonl");
};

const turnLines = async (): Promise<string[]> => {
  const { records } = JSON.parse(await readFile(FIXTURE, "utf8")) as { records: Record<string, unknown>[] };
  // Claude Code writes one record per content block, each repeating the
  // request's usage; an earlier streaming snapshot of msg_contract_0002 with a
  // smaller output count must be superseded by its final record, not added.
  const finalRecord = records[3] as { message: { usage: Record<string, unknown> } };
  const snapshot = structuredClone(finalRecord);
  snapshot.message.usage = { ...snapshot.message.usage, output_tokens: 1 };
  const withSnapshot = [...records.slice(0, 3), snapshot, ...records.slice(3)];
  return withSnapshot.map((record) => JSON.stringify(record));
};

const appendTurn = async (file: string, lines: readonly string[]): Promise<void> => {
  await appendFile(file, `${lines.join("\n")}\n`);
};

const SESSION = "ses-enricher-0001";

const session = (transcriptPath: string, options: ClaudeTranscriptUsageEnricherOptions = {}) => {
  const harness = createTestHook({
    adapters: [createClaudeCodeAdapter()],
    payloadEnrichers: [createClaudeTranscriptUsageEnricher(options)],
  });
  const base = { session_id: SESSION, transcript_path: transcriptPath, cwd: "/workspace/contract-repo" };
  const send = async (payload: Record<string, unknown>, suppress = false) =>
    harness.hook.ingest(
      { payload: { ...base, ...payload }, transport: "hook-stdin", providerHint: "claude-code" },
      suppress ? { suppress: true } : undefined,
    );
  const start = (source = "startup") => send({ hook_event_name: "SessionStart", source, model: "claude-synthetic-opus-9" });
  const stop = async (promptId: string, extra: Record<string, unknown> = {}) => {
    const outcome = await send({ hook_event_name: "Stop", prompt_id: promptId, stop_hook_active: false, ...extra });
    return outcome.events;
  };
  return { harness, send, start, stop };
};

type GenerationEnd = Extract<CanonicalEvent, { type: "generation.end" }>;

const generationEnds = (events: readonly CanonicalEvent[]): GenerationEnd[] =>
  events.filter((event): event is GenerationEnd => event.type === "generation.end");

/** The stop's own generation (the turn's, or the subagent run's): built after its requests'. */
const generationEnd = (events: readonly CanonicalEvent[]): GenerationEnd => {
  const end = generationEnds(events).at(-1);
  if (end === undefined) {
    throw new Error(`expected generation.end, got ${events.map((event) => event.type).join(", ")}`);
  }
  return end;
};

/** The per-request generations: every generation of the stop but its own. */
const requestEnds = (events: readonly CanonicalEvent[]): GenerationEnd[] => generationEnds(events).slice(0, -1);

/** What the request generations add up to: the turn's total. */
const totalOf = (ends: readonly GenerationEnd[]) => ({
  inputTokens: ends.reduce((sum, end) => sum + (end.usage?.inputTokens ?? 0), 0),
  cachedInputTokens: ends.reduce((sum, end) => sum + (end.usage?.cachedInputTokens ?? 0), 0),
  cacheCreationInputTokens: ends.reduce((sum, end) => sum + (end.usage?.cacheCreationInputTokens ?? 0), 0),
  outputTokens: ends.reduce((sum, end) => sum + (end.usage?.outputTokens ?? 0), 0),
});

/** The turn's usage as the stop reports it: on its requests, and never on the turn itself. */
const turnUsage = (events: readonly CanonicalEvent[]) => {
  expect(generationEnd(events).usage).toBeUndefined();
  const requests = requestEnds(events);
  for (const request of requests) {
    expect(request.usage?.temporality).toBe("delta");
    expect(request.usagePartial).toBe(false);
  }
  return requests.length === 0 ? undefined : totalOf(requests);
};

describe("Claude Code transcript usage: turn totals from a cursor", () => {
  it("SessionStart before the transcript exists, then Stop: one generation per request of the first turn", async () => {
    const file = await tempTranscript();
    const { start, stop } = session(file);
    await start();
    await appendTurn(file, await turnLines());
    const events = await stop("p1");
    const turn = generationEnd(events);
    expect(turn.model.modelId).toBe("claude-synthetic-opus-9");
    expect(turn.usage).toBeUndefined();
    const requests = requestEnds(events);
    // msg_contract_0001 and msg_contract_0002, once each: the streaming snapshot
    // of 0002 is the same request, and the sidechain and `<synthetic>` records are not counted.
    expect(requests.map((request) => request.usage)).toEqual([
      expect.objectContaining({ temporality: "delta", ...FIRST_REQUEST }),
      expect.objectContaining({ temporality: "delta", ...LAST_REQUEST }),
    ]);
    expect(requests.map((request) => request.model.modelId)).toEqual([
      "claude-synthetic-opus-9",
      "claude-synthetic-opus-9",
    ]);
    expect(new Set(requests.map((request) => request.generationId)).size).toBe(2);
    expect(requests.map((request) => request.generationId)).not.toContain(turn.generationId);
    expect(turnUsage(events)).toEqual(TURN_TOTAL);
  });

  it("each Stop counts only what was written since the previous one", async () => {
    const file = await tempTranscript();
    const { start, stop } = session(file);
    await start();
    await appendTurn(file, await turnLines());
    const first = requestEnds(await stop("p1")).map((request) => request.generationId);
    // Second turn: the same records again, with fresh request ids.
    const second = (await turnLines()).map((line) => line.replaceAll("msg_contract_", "msg_second_"));
    await appendTurn(file, second);
    const events = await stop("p2");
    expect(turnUsage(events)).toEqual(TURN_TOTAL);
    expect(requestEnds(events).map((request) => request.generationId)).not.toEqual(expect.arrayContaining(first));
    // A stop with nothing new reports no usage rather than a repeat.
    const idle = await stop("p3");
    expect(generationEnds(idle)).toHaveLength(1);
    expect(turnUsage(idle)).toBeUndefined();
  });

  it("a resumed session does not count the history it resumed", async () => {
    const file = await tempTranscript();
    await writeFile(file, `${(await turnLines()).join("\n")}\n`);
    const { start, stop } = session(file);
    await start("resume");
    const next = (await turnLines()).map((line) => line.replaceAll("msg_contract_", "msg_resumed_"));
    await appendTurn(file, next.slice(0, 3)); // the user prompt, request 0001, its tool result
    expect(turnUsage(await stop("p1"))).toEqual(FIRST_REQUEST);
  });

  it("a compaction restart keeps the cursor of the turn it interrupted", async () => {
    const file = await tempTranscript();
    const { start, stop } = session(file);
    await start();
    const lines = await turnLines();
    await appendTurn(file, lines.slice(0, 3));
    await start("compact");
    await appendTurn(file, lines.slice(3));
    expect(turnUsage(await stop("p1"))).toEqual(TURN_TOTAL);
  });

  it("without a cursor, falls back to the last request and says it is partial", async () => {
    const file = await tempTranscript();
    await appendTurn(file, await turnLines());
    const { stop } = session(file);
    const events = await stop("p1");
    const end = generationEnd(events);
    expect(requestEnds(events)).toHaveLength(0);
    expect(end.usage).toMatchObject(LAST_REQUEST);
    expect(end.usagePartial).toBe(true);
    // The fallback moved the cursor to the end, so the next turn is exact again.
    await appendTurn(file, (await turnLines()).map((line) => line.replaceAll("msg_contract_", "msg_next_")));
    expect(turnUsage(await stop("p2"))).toEqual(TURN_TOTAL);
  });

  it("a range over the cap falls back to the tail, partial", async () => {
    const file = await tempTranscript();
    const { start, stop } = session(file, { maxRangeBytes: 65_536 });
    await start();
    const filler = JSON.stringify({ type: "user", message: { content: "x".repeat(1_000) } });
    await appendTurn(file, [...Array.from({ length: 100 }, () => filler), ...(await turnLines())]);
    const end = generationEnd(await stop("p1"));
    expect(end.usage).toMatchObject(LAST_REQUEST);
    expect(end.usagePartial).toBe(true);
  });

  it("a transcript that shrank falls back to the tail, partial", async () => {
    const file = await tempTranscript();
    const { start, stop } = session(file);
    await writeFile(file, `${(await turnLines()).join("\n")}\n`);
    await start("resume");
    await writeFile(file, `${(await turnLines()).slice(3).join("\n")}\n`);
    const end = generationEnd(await stop("p1"));
    expect(end.usagePartial).toBe(true);
    expect(end.usage).toMatchObject(LAST_REQUEST);
  });

  it("leaves a half-written last line for the next stop", async () => {
    const file = await tempTranscript();
    const { start, stop } = session(file);
    await start();
    const lines = await turnLines();
    const finalLine = lines[4] ?? "";
    await appendFile(file, `${lines.slice(0, 4).join("\n")}\n${finalLine.slice(0, 40)}`);
    const first = await stop("p1");
    // Only msg_contract_0001 and the streaming snapshot of 0002 are complete.
    expect(turnUsage(first)).toMatchObject({ outputTokens: 20 + 1 });
    await appendFile(file, `${finalLine.slice(40)}\n`);
    const second = await stop("p2");
    expect(turnUsage(second)).toMatchObject({ outputTokens: 412 });
    // The rest of 0002 is the same request: it keeps its generation id, so a
    // receiver keyed on it replaces the snapshot instead of adding to it.
    expect(requestEnds(second)[0]?.generationId).toBe(requestEnds(first)[1]?.generationId);
  });

  it("StopFailure is summed the same way", async () => {
    const file = await tempTranscript();
    const { start, send } = session(file);
    await start();
    await appendTurn(file, await turnLines());
    const outcome = await send({ hook_event_name: "StopFailure", prompt_id: "p1", error_type: "max_output_tokens" });
    expect(generationEnd(outcome.events).outcome).toBe("error");
    expect(turnUsage(outcome.events)).toEqual(TURN_TOTAL);
  });

  it("never overrides usage a wrapper attached, and does not count it again", async () => {
    const file = await tempTranscript();
    const { start, stop } = session(file);
    await start();
    await appendTurn(file, await turnLines());
    const ownEvents = await stop("p1", { usage: { input_tokens: 1, output_tokens: 2 } });
    const own = generationEnd(ownEvents);
    expect(requestEnds(ownEvents)).toHaveLength(0);
    expect(own.usage).toMatchObject({ inputTokens: 1, outputTokens: 2 });
    expect(own.usagePartial).toBeUndefined();
    expect(turnUsage(await stop("p2"))).toBeUndefined();
  });

  it("a redelivered Stop does not move the cursor", async () => {
    const file = await tempTranscript();
    const { start, send, stop } = session(file);
    await start();
    await appendTurn(file, await turnLines());
    await send({ hook_event_name: "Stop", prompt_id: "p1", stop_hook_active: false }, true);
    expect(turnUsage(await stop("p1"))).toEqual(TURN_TOTAL);
  });

  it("a missing transcript at Stop attaches nothing and keeps the cursor", async () => {
    const file = await tempTranscript();
    const { start, stop } = session(file);
    await start();
    expect(turnUsage(await stop("p1"))).toBeUndefined();
    await appendTurn(file, await turnLines());
    expect(turnUsage(await stop("p2"))).toEqual(TURN_TOTAL);
  });

  it("without the enricher, otel-hook reads nothing", async () => {
    const file = await tempTranscript();
    await appendTurn(file, await turnLines());
    const harness = createTestHook({ adapters: [createClaudeCodeAdapter()] });
    const outcome = await harness.hook.ingest({
      payload: { hook_event_name: "Stop", session_id: SESSION, transcript_path: file, prompt_id: "p1" },
      transport: "hook-stdin",
      providerHint: "claude-code",
    });
    expect(generationEnd(outcome.events).usage).toBeUndefined();
  });
});

/** The fixture's turn lines, stamped one per `stepMillis` from `startMillis`, as Claude Code writes them. */
const stampedTurnLines = async (startMillis: number, stepMillis: number): Promise<string[]> =>
  (await turnLines()).map((line, index) =>
    JSON.stringify({ ...JSON.parse(line), timestamp: new Date(startMillis + index * stepMillis).toISOString() }),
  );

describe("Claude Code transcript usage: each request at its own time (issue #82)", () => {
  // Lines of `turnLines()`: 0 prompt, 1 request 0001, 2 its tool result,
  // 3 a streaming snapshot of 0002, 4 request 0002, 5 sidechain, 6 `<synthetic>`, 7 system.
  /** `createTestHook`'s fixed clock: the time every stop here runs at. */
  const STOP_AT = 1_700_000_000_000;
  const T0 = STOP_AT - 3_600_000;
  const STEP = 60_000;
  const at = (line: number): number => T0 + line * STEP;

  it("starts a request when the thread record before it was written, and ends it at its last record", async () => {
    const file = await tempTranscript();
    const { start, stop } = session(file);
    await start();
    await appendTurn(file, await stampedTurnLines(T0, STEP));
    const events = await stop("p1");
    const starts = new Map(
      events.flatMap((event) => (event.type === "generation.start" ? [[event.generationId, event.occurredAt]] : [])),
    );
    const requests = requestEnds(events);
    expect(requests.map((request) => [starts.get(request.generationId), request.occurredAt])).toEqual([
      [at(0), at(1)], // sent after the prompt, answered at its record
      [at(2), at(4)], // sent after the tool result; its snapshot at 3, its final record at 4
    ]);
    // Stated, so a metric does not measure a request from the turn's prompt.
    expect(requests.map((request) => request.durationMillis)).toEqual([STEP, 2 * STEP]);
    // No prompt was recorded in this session: the turn starts at its first request.
    const turn = generationEnd(events);
    expect(starts.get(turn.generationId)).toBe(at(0));
  });

  it("a request reported again keeps its generation id; another session's does not share it", async () => {
    // The same turn read twice, each time from a file of its own.
    const ids = async (sessionId: string): Promise<string[]> => {
      const own = await tempTranscript();
      const harness = createTestHook({
        adapters: [createClaudeCodeAdapter()],
        payloadEnrichers: [createClaudeTranscriptUsageEnricher()],
      });
      const send = (payload: Record<string, unknown>) =>
        harness.hook.ingest({
          payload: { session_id: sessionId, transcript_path: own, cwd: "/workspace/contract-repo", ...payload },
          transport: "hook-stdin",
          providerHint: "claude-code",
        });
      await send({ hook_event_name: "SessionStart", source: "startup" });
      await appendTurn(own, await stampedTurnLines(T0, STEP));
      const outcome = await send({ hook_event_name: "Stop", prompt_id: "p1", stop_hook_active: false });
      return requestEnds(outcome.events).map((request) => request.generationId);
    };
    expect(await ids("ses-ids-a")).toEqual(await ids("ses-ids-a"));
    expect(await ids("ses-ids-a")).not.toEqual(await ids("ses-ids-b"));
  });

  it("a transcript without timestamps reports its requests at the stop", async () => {
    const file = await tempTranscript();
    const { start, stop } = session(file);
    await start();
    await appendTurn(file, await turnLines());
    const events = await stop("p1");
    const turn = generationEnd(events);
    for (const request of requestEnds(events)) {
      expect(request.occurredAt).toBe(turn.occurredAt);
      expect(request.durationMillis).toBe(0);
    }
  });

  it("never places a request after the stop that reports it", async () => {
    const file = await tempTranscript();
    const { start, stop } = session(file);
    await start();
    // A clock skew: the transcript says the requests ran an hour from now.
    await appendTurn(file, await stampedTurnLines(STOP_AT + 3_600_000, STEP));
    const events = await stop("p1");
    const turn = generationEnd(events);
    expect(requestEnds(events)).toHaveLength(2);
    for (const request of requestEnds(events)) {
      expect(request.occurredAt).toBe(turn.occurredAt);
      expect(request.durationMillis).toBe(0);
    }
  });

  it("merges consecutive requests past the bound, keeping every token", async () => {
    const file = await tempTranscript();
    const { start, stop } = session(file);
    await start();
    const requests = 300;
    const lines = Array.from({ length: requests }, (_, index) =>
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(T0 + index * 1_000).toISOString(),
        requestId: `req_bound_${String(index)}`,
        message: {
          id: `msg_bound_${String(index)}`,
          model: "claude-synthetic-opus-9",
          usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3 },
        },
      }),
    );
    await appendTurn(file, lines);
    const events = await stop("p1");
    const ends = requestEnds(events);
    expect(ends.length).toBeLessThanOrEqual(128);
    expect(ends.length).toBeGreaterThan(64);
    expect(turnUsage(events)).toEqual({
      inputTokens: requests * (1 + 3),
      cachedInputTokens: requests * 3,
      cacheCreationInputTokens: 0,
      outputTokens: requests * 2,
    });
    // Each merged generation spans the requests it holds, in order.
    const occurred = ends.map((end) => end.occurredAt);
    expect(occurred).toEqual([...occurred].sort((a, b) => a - b));
    expect(occurred.at(-1)).toBe(T0 + (requests - 1) * 1_000);
  });

  it("fits the requests in a lowered event limit instead of dropping their tokens", async () => {
    const file = await tempTranscript();
    const harness = createTestHook({
      adapters: [createClaudeCodeAdapter()],
      payloadEnrichers: [createClaudeTranscriptUsageEnricher()],
      config: { privacy: { limits: { maxEventsPerInvocation: 8 } } },
    });
    const send = (payload: Record<string, unknown>) =>
      harness.hook.ingest({
        payload: { session_id: SESSION, transcript_path: file, cwd: "/workspace/contract-repo", ...payload },
        transport: "hook-stdin",
        providerHint: "claude-code",
      });
    await send({ hook_event_name: "SessionStart", source: "startup" });
    const lines = Array.from({ length: 10 }, (_, index) =>
      JSON.stringify({
        type: "assistant",
        timestamp: new Date(T0 + index * 1_000).toISOString(),
        message: { id: `msg_limit_${String(index)}`, model: "claude-synthetic-opus-9", usage: { input_tokens: 1, output_tokens: 1 } },
      }),
    );
    await appendTurn(file, lines);
    const outcome = await send({ hook_event_name: "Stop", prompt_id: "p1", stop_hook_active: false });
    expect(outcome.events.length).toBeLessThanOrEqual(8);
    expect(requestEnds(outcome.events)).toHaveLength(2);
    expect(turnUsage(outcome.events)).toMatchObject({ inputTokens: 10, outputTokens: 10 });
  });
});

/**
 * Issue #68: a subagent's requests live in its own transcript
 * (`agent_transcript_path`, every record `isSidechain`), so the parent's `Stop`
 * never counts them. `SubagentStop` sums them from a cursor of their own and
 * reports them on the subagent's generation, never on the parent turn.
 */
describe("Claude Code transcript usage: subagent requests", () => {
  const SUBAGENT_FIXTURE = path.resolve(path.dirname(FIXTURE), "subagent-transcript-turn.json");
  const AGENT = "agent-contract-0001";
  /** The fixture's two subagent requests, summed. */
  const SUBAGENT_TOTAL = {
    inputTokens: 7 + 2_000 + 500 + (4 + 2_600 + 300),
    cachedInputTokens: 2_000 + 2_600,
    cacheCreationInputTokens: 500 + 300,
    outputTokens: 30 + 250,
  };
  const SUBAGENT_LAST_REQUEST = {
    inputTokens: 4 + 2_600 + 300,
    cachedInputTokens: 2_600,
    cacheCreationInputTokens: 300,
    outputTokens: 250,
  };

  const subagentLines = async (agentId = AGENT): Promise<string[]> => {
    const { records } = JSON.parse(await readFile(SUBAGENT_FIXTURE, "utf8")) as { records: Record<string, unknown>[] };
    return records.map((record) => JSON.stringify({ ...record, agentId }));
  };

  const agentTranscript = (main: string, agentId = AGENT): string =>
    path.join(path.dirname(main), `agent-${agentId}.jsonl`);

  /** The subagent run's own generation: built after its requests'. */
  const subagentGeneration = (events: readonly CanonicalEvent[], agentId = AGENT) =>
    generationEnds(events)
      .filter((end) => end.subagentId === agentId)
      .at(-1);

  /** The subagent's usage as its stop reports it: on its requests, inside the subagent. */
  const subagentUsage = (events: readonly CanonicalEvent[], agentId = AGENT) => {
    const ends = generationEnds(events).filter((end) => end.subagentId === agentId);
    expect(ends.at(-1)?.usage).toBeUndefined();
    const requests = ends.slice(0, -1);
    for (const request of requests) {
      expect(request.usage?.temporality).toBe("delta");
      expect(request.usagePartial).toBe(false);
    }
    return requests.length === 0 ? undefined : totalOf(requests);
  };

  const subagentEnd = (events: readonly CanonicalEvent[]) => {
    const end = events.find((event) => event.type === "subagent.end");
    if (end?.type !== "subagent.end") {
      throw new Error(`expected subagent.end, got ${events.map((event) => event.type).join(", ")}`);
    }
    return end;
  };

  const subagentStop = (agentTranscriptPath: string, agentId = AGENT, extra: Record<string, unknown> = {}) => ({
    hook_event_name: "SubagentStop",
    agent_id: agentId,
    agent_type: "Explore",
    agent_transcript_path: agentTranscriptPath,
    stop_hook_active: false,
    ...extra,
  });

  it("reports the subagent's requests on its own generation and leaves the parent turn unchanged", async () => {
    const file = await tempTranscript();
    const agentFile = agentTranscript(file);
    const { start, send, stop } = session(file);
    await start();
    await send({ hook_event_name: "SubagentStart", agent_id: AGENT, agent_type: "Explore" });
    await appendTurn(agentFile, await subagentLines());
    const outcome = await send(subagentStop(agentFile));

    const generation = subagentGeneration(outcome.events);
    expect(generation?.model.modelId).toBe("claude-synthetic-haiku-9");
    expect(subagentUsage(outcome.events)).toEqual(SUBAGENT_TOTAL);
    expect(generationEnds(outcome.events)).toHaveLength(3);
    for (const event of outcome.events.filter((event) => event.type.startsWith("generation."))) {
      expect(event.subagentId).toBe(AGENT);
    }
    // Not restated on the subagent span: one record carries the subagent's tokens.
    expect(subagentEnd(outcome.events).usage).toBeUndefined();

    // The parent's turn, written meanwhile, is counted exactly as without a subagent.
    await appendTurn(file, await turnLines());
    const parentEvents = await stop("p1");
    const parent = generationEnd(parentEvents);
    expect(parent.subagentId).toBeUndefined();
    expect(parent.model.modelId).toBe("claude-synthetic-opus-9");
    expect(turnUsage(parentEvents)).toEqual(TURN_TOTAL);
    for (const request of requestEnds(parentEvents)) {
      expect(request.subagentId).toBeUndefined();
    }
  });

  it("a subagent's model never renames the session's own generations", async () => {
    const file = await tempTranscript();
    const agentFile = agentTranscript(file);
    const { start, send, stop } = session(file);
    await start();
    await appendTurn(agentFile, await subagentLines());
    await send(subagentStop(agentFile));
    // A turn with no transcript records falls back to the session's model.
    const parent = generationEnd(await stop("p1"));
    expect(parent.model.modelId).toBe("claude-synthetic-opus-9");
  });

  it("a redelivered SubagentStop counts nothing again; a continued one counts only what is new", async () => {
    const file = await tempTranscript();
    const agentFile = agentTranscript(file);
    const { start, send } = session(file);
    await start();
    const lines = await subagentLines();
    await appendTurn(agentFile, lines.slice(0, 2));
    const first = await send(subagentStop(agentFile));
    expect(subagentUsage(first.events)).toMatchObject({ outputTokens: 30 });

    const redelivered = await send(subagentStop(agentFile), true);
    expect(subagentGeneration(redelivered.events)?.usage).toBeUndefined();

    // A hook-continued stop of the same subagent: only the requests since the last one.
    await appendTurn(agentFile, lines.slice(2));
    const continued = await send(subagentStop(agentFile, AGENT, { stop_hook_active: true }));
    expect(subagentUsage(continued.events)).toEqual(SUBAGENT_LAST_REQUEST);

    const idle = await send(subagentStop(agentFile, AGENT, { stop_hook_active: true }));
    expect(subagentGeneration(idle.events)).toBeUndefined();
    expect(subagentEnd(idle.events).usage).toBeUndefined();
  });

  it("keeps one cursor per subagent, apart from the session's", async () => {
    const file = await tempTranscript();
    const firstAgent = agentTranscript(file, "agent-contract-0001");
    const secondAgent = agentTranscript(file, "agent-contract-0002");
    const { start, send, stop } = session(file);
    await start();
    await appendTurn(firstAgent, await subagentLines("agent-contract-0001"));
    await appendTurn(secondAgent, await subagentLines("agent-contract-0002"));
    await appendTurn(file, await turnLines());
    const first = await send(subagentStop(firstAgent, "agent-contract-0001"));
    const second = await send(subagentStop(secondAgent, "agent-contract-0002"));
    expect(subagentUsage(first.events, "agent-contract-0001")).toEqual(SUBAGENT_TOTAL);
    expect(subagentUsage(second.events, "agent-contract-0002")).toEqual(SUBAGENT_TOTAL);
    expect(turnUsage(await stop("p1"))).toEqual(TURN_TOTAL);
  });

  it("skips records of another agent in the same file", async () => {
    const file = await tempTranscript();
    const agentFile = agentTranscript(file);
    const { start, send } = session(file);
    await start();
    await appendTurn(agentFile, [
      ...(await subagentLines()),
      ...(await subagentLines("agent-contract-other")).map((line) => line.replaceAll("msg_contract_sub_", "msg_other_")),
    ]);
    const outcome = await send(subagentStop(agentFile));
    expect(subagentUsage(outcome.events)).toEqual(SUBAGENT_TOTAL);
  });

  it("a subagent transcript over the cap falls back to its last request, partial", async () => {
    const file = await tempTranscript();
    const agentFile = agentTranscript(file);
    const { start, send } = session(file, { maxRangeBytes: 65_536 });
    await start();
    const filler = JSON.stringify({ type: "user", isSidechain: true, message: { content: "x".repeat(1_000) } });
    await appendTurn(agentFile, [...Array.from({ length: 100 }, () => filler), ...(await subagentLines())]);
    const outcome = await send(subagentStop(agentFile));
    expect(subagentGeneration(outcome.events)?.usage).toMatchObject(SUBAGENT_LAST_REQUEST);
    expect(subagentGeneration(outcome.events)?.usagePartial).toBe(true);
  });

  it("without agent_transcript_path, or with an unusable one, attaches nothing", async () => {
    const file = await tempTranscript();
    const { start, send } = session(file);
    await start();
    const withoutPath: Record<string, unknown> = subagentStop("/unused.jsonl");
    delete withoutPath.agent_transcript_path;
    const bare = await send(withoutPath);
    expect(subagentGeneration(bare.events)).toBeUndefined();
    expect(subagentEnd(bare.events).usage).toBeUndefined();
    const relative = await send(subagentStop("relative/agent.jsonl", "agent-contract-0002"));
    expect(subagentGeneration(relative.events, "agent-contract-0002")).toBeUndefined();
  });

  it("usage a wrapper attached to SubagentStop is reported on the subagent's generation too", async () => {
    const file = await tempTranscript();
    const agentFile = agentTranscript(file);
    const { start, send } = session(file);
    await start();
    await appendTurn(agentFile, await subagentLines());
    const outcome = await send(subagentStop(agentFile, AGENT, { usage: { input_tokens: 1, output_tokens: 2 } }));
    expect(subagentGeneration(outcome.events)?.usage).toMatchObject({ inputTokens: 1, outputTokens: 2 });
    expect(subagentEnd(outcome.events).usage).toBeUndefined();
    // The wrapper's figure covered the file so far: the next stop does not count it again.
    const next = await send(subagentStop(agentFile, AGENT, { stop_hook_active: true }));
    expect(subagentGeneration(next.events)).toBeUndefined();
  });
});

describe("readClaudeTranscriptRange", () => {
  it("sums distinct main-thread requests and reports where it stopped", async () => {
    const file = await tempTranscript();
    const lines = await turnLines();
    await appendTurn(file, lines);
    const range = await readClaudeTranscriptRange(file, 0);
    expect(range).toMatchObject({
      status: "found",
      model: "claude-synthetic-opus-9",
      requestCount: 2,
      usage: { input_tokens: 8, output_tokens: 432, cache_read_input_tokens: 119_000, cache_creation_input_tokens: 7_600 },
    });
    if (range.status !== "found") throw new Error("unreachable");
    expect(range.endOffset).toBe(Buffer.byteLength(`${lines.join("\n")}\n`));
    expect(JSON.stringify(range)).not.toContain("Synthetic placeholder");
  });

  it("lists each request with usage once, in order, timed from the transcript", async () => {
    const file = await tempTranscript();
    const base = Date.UTC(2026, 0, 2, 3, 4, 5);
    const stamp = (record: Record<string, unknown>, offset: number) =>
      JSON.stringify({ ...record, timestamp: new Date(base + offset).toISOString() });
    await appendTurn(file, [
      stamp({ type: "user", message: { content: "Synthetic placeholder prompt." } }, 0),
      // No `message.id`: the request id keys it, on each of its two records.
      stamp({ type: "assistant", requestId: "req_only", message: { model: "m-1", usage: { input_tokens: 1, output_tokens: 1 } } }, 10),
      stamp({ type: "assistant", requestId: "req_only", message: { model: "m-1", usage: { input_tokens: 1, output_tokens: 5 } } }, 20),
      // A subagent's record in the main transcript is not a step of the main thread.
      stamp({ type: "user", isSidechain: true, message: { content: "Synthetic placeholder." } }, 25),
      stamp({ type: "user", message: { content: [{ type: "tool_result", content: "Synthetic placeholder." }] } }, 30),
      stamp({ type: "assistant", message: { id: "msg_two", model: "m-2", usage: { input_tokens: 2, output_tokens: 2 } } }, 45),
    ]);
    const range = await readClaudeTranscriptRange(file, 0);
    if (range.status !== "found") throw new Error("expected a range");
    expect(range.requests).toEqual([
      {
        id: "req_only",
        model: "m-1",
        usage: { input_tokens: 1, output_tokens: 5 },
        startedAtMillis: base,
        endedAtMillis: base + 20,
      },
      {
        id: "msg_two",
        model: "m-2",
        usage: { input_tokens: 2, output_tokens: 2 },
        startedAtMillis: base + 30,
        endedAtMillis: base + 45,
      },
    ]);
    expect(range.usage).toMatchObject({ input_tokens: 3, output_tokens: 7 });
  });

  it("skips the requests a forked session copied from the session it forked", async () => {
    // `claude --resume <id> --fork-session` writes a new transcript that starts
    // with the forked session's history: each copied assistant record keeps its
    // `requestSessionId`, the session that made (and reported) the request.
    const file = await tempTranscript();
    const base = Date.UTC(2026, 0, 2, 3, 4, 5);
    const record = (fields: Record<string, unknown>, offset: number) =>
      JSON.stringify({ ...fields, sessionId: "ses-fork", timestamp: new Date(base + offset).toISOString() });
    const usage = (input: number, output: number) => ({ input_tokens: input, output_tokens: output });
    await appendTurn(file, [
      record({ type: "user", message: { content: "Synthetic placeholder prompt." } }, 0),
      record(
        { type: "assistant", requestSessionId: "ses-original", message: { id: "msg_copied", model: "m-1", usage: usage(7, 3) } },
        10,
      ),
      record({ type: "user", message: { content: "Synthetic placeholder prompt." } }, 1_000),
      // The fork's own requests: no requestSessionId, or its own session's.
      record({ type: "assistant", message: { id: "msg_fork_1", model: "m-1", usage: usage(2, 2) } }, 1_020),
      record(
        { type: "assistant", requestSessionId: "ses-fork", message: { id: "msg_fork_2", model: "m-1", usage: usage(1, 4) } },
        1_040,
      ),
    ]);
    const range = await readClaudeTranscriptRange(file, 0);
    if (range.status !== "found") throw new Error("expected a range");
    expect(range.requests.map((request) => request.id)).toEqual(["msg_fork_1", "msg_fork_2"]);
    expect(range.requestCount).toBe(2);
    expect(range.usage).toMatchObject({ input_tokens: 3, output_tokens: 6 });
    expect(range.requests[0]?.startedAtMillis).toBe(base + 1_000);
  });

  it("reads a subagent's sidechain records only when asked to, for that agent", async () => {
    const file = await tempTranscript();
    const { records } = JSON.parse(
      await readFile(path.resolve(path.dirname(FIXTURE), "subagent-transcript-turn.json"), "utf8"),
    ) as { records: unknown[] };
    await appendTurn(file, records.map((record) => JSON.stringify(record)));
    expect(await readClaudeTranscriptRange(file, 0)).toMatchObject({ status: "found", requestCount: 0 });
    expect(await readClaudeTranscriptRange(file, 0, { agentId: "agent-contract-0001" })).toMatchObject({
      status: "found",
      model: "claude-synthetic-haiku-9",
      requestCount: 2,
      usage: { input_tokens: 11, output_tokens: 280, cache_read_input_tokens: 4_600, cache_creation_input_tokens: 800 },
    });
    expect(await readClaudeTranscriptRange(file, 0, { agentId: "agent-contract-other" })).toMatchObject({
      status: "found",
      requestCount: 0,
    });
  });

  it("reports truncation, the cap, bad offsets, and missing files", async () => {
    const file = await tempTranscript();
    await appendTurn(file, await turnLines());
    expect(await readClaudeTranscriptRange(file, 10_000_000)).toEqual({ status: "unavailable", reason: "truncated" });
    expect(await readClaudeTranscriptRange(file, -1)).toEqual({ status: "unavailable", reason: "invalid-path" });
    expect(await readClaudeTranscriptRange(`${file}.missing.jsonl`, 0)).toEqual({
      status: "unavailable",
      reason: "unreadable",
    });
    const filler = JSON.stringify({ type: "user", message: { content: "x".repeat(1_000) } });
    await appendTurn(file, Array.from({ length: 100 }, () => filler));
    expect(await readClaudeTranscriptRange(file, 0, { maxRangeBytes: 65_536 })).toEqual({
      status: "unavailable",
      reason: "over-cap",
    });
  });
});

describe("the readTranscriptUsage setting", () => {
  it("is off by default", () => {
    expect(readsClaudeTranscriptUsage(DEFAULT_CONFIG)).toBe(false);
    const resolved = resolveConfig([]);
    if (resolved.status !== "ok") throw new Error("unreachable");
    expect(readsClaudeTranscriptUsage(resolved.config)).toBe(false);
  });

  it("is turned on by OTEL_HOOK_CLAUDE_TRANSCRIPT_USAGE, a config file, or --claude-transcript-usage", () => {
    const fromEnv = parseEnvironmentConfig({ OTEL_HOOK_CLAUDE_TRANSCRIPT_USAGE: "1" });
    expect(fromEnv.patch.providers).toEqual({ claudeCode: { readTranscriptUsage: true } });

    const resolved = resolveConfig([
      { source: "file", patch: { providers: { claudeCode: { readTranscriptUsage: true } } } },
    ]);
    if (resolved.status !== "ok") throw new Error("unreachable");
    expect(readsClaudeTranscriptUsage(resolved.config)).toBe(true);

    const parsed = parseCliArgs(["run", "--provider", "claude-code", "--claude-transcript-usage"]);
    if (parsed.status !== "command" || parsed.command.name !== "run") throw new Error("expected a run command");
    expect(policyFlagsToPatch(parsed.command.policy).providers).toEqual({ claudeCode: { readTranscriptUsage: true } });
  });
});
