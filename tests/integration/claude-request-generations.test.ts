import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_CONFIG,
  DEFAULT_EXPORTER_POLICY,
} from "../../src/config/schema.js";
import { createHookRuntime } from "../../src/integration/hook-runtime.js";
import { createClaudeCodeAdapter } from "../../src/providers/claude/adapter.js";
import { createProviderRegistry } from "../../src/providers/registry.js";
import { createFixedClock } from "../../src/runtime/clock.js";
import {
  startCapturingCollector,
  type CapturingCollector,
} from "../helpers/collector.js";
import { decodeAllExportedSpans, type DecodedSpan } from "../helpers/otlp.js";

/**
 * Issue #82: with `providers.claudeCode.readTranscriptUsage`, each model request
 * of a turn is exported as a generation span of its own, at the time it ran.
 *
 * The case from the issue: a prompt at 23:58:49, a verification run that
 * finished at 00:03:44, and a `Stop` at 00:07:17. A receiver that books usage at
 * a generation's end time must find the requests made before 00:03:44 there,
 * not at the stop. Each "process" is a fresh runtime over a shared state
 * directory; payloads and transcript records are synthetic.
 */

const PROMPT_AT = Date.UTC(2026, 11, 2, 23, 58, 49);
const RUN_FINISHED_AT = Date.UTC(2026, 11, 3, 0, 3, 44);
const STOP_AT = Date.UTC(2026, 11, 3, 0, 7, 17);
const CWD = "/workspace/request-generations-demo";
const SESSION = "ses-request-generations";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const tempDir = async (prefix: string): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

const withCollector = async (): Promise<CapturingCollector> => {
  const collector = await startCapturingCollector();
  cleanups.push(() => collector.close());
  return collector;
};

const runCallback = async (options: {
  readonly stateRootDir: string;
  readonly collector: CapturingCollector;
  readonly at: number;
  readonly payload: Record<string, unknown>;
}): Promise<void> => {
  const runtime = createHookRuntime({
    config: {
      ...DEFAULT_CONFIG,
      exporter: {
        ...DEFAULT_EXPORTER_POLICY,
        endpoint: options.collector.url,
        timeoutMillis: 5_000,
        maxRetryAttempts: 0,
      },
      detection: { ...DEFAULT_CONFIG.detection, minimumConfidence: "weak" },
      providers: { claudeCode: { readTranscriptUsage: true } },
    },
    registry: createProviderRegistry([createClaudeCodeAdapter()]),
    stateRootDir: options.stateRootDir,
    installationId: "test-install",
    providerNamespace: "claude-code",
    clock: createFixedClock({ startMillis: options.at }),
  });
  try {
    const outcome = await runtime.process({
      payload: options.payload,
      transport: "hook-stdin",
      providerHint: "claude-code",
    });
    expect(outcome.ingest.attribution).toBe("attributed");
  } finally {
    await runtime.shutdown();
  }
};

const record = (at: number, body: Record<string, unknown>): string =>
  JSON.stringify({
    isSidechain: false,
    sessionId: SESSION,
    timestamp: new Date(at).toISOString(),
    ...body,
  });

const assistant = (
  at: number,
  id: string,
  usage: Record<string, unknown>,
): string =>
  record(at, {
    type: "assistant",
    requestId: `req_${id}`,
    message: {
      id: `msg_${id}`,
      role: "assistant",
      model: "claude-synthetic-opus-9",
      usage,
    },
  });

const toolResult = (at: number): string =>
  record(at, {
    type: "user",
    message: {
      role: "user",
      content: [{ type: "tool_result", content: "Synthetic placeholder." }],
    },
  });

const generationSpans = (
  collector: CapturingCollector,
): readonly DecodedSpan[] =>
  decodeAllExportedSpans(collector.bodiesFor("/v1/traces")).filter(
    (span) => span.attributes["gen_ai.operation.name"] === "chat",
  );

const seconds = (value: number): number => value * 1_000;

describe("Claude Code usage per model request (issue #82)", () => {
  it("exports one generation span per request, at the time it ran, and none of it on the turn", async () => {
    const stateRootDir = await tempDir("otel-hook-request-state-");
    const transcript = path.join(
      await tempDir("otel-hook-request-transcript-"),
      "session.jsonl",
    );
    const collector = await withCollector();
    const base = { session_id: SESSION, transcript_path: transcript, cwd: CWD };

    await runCallback({
      stateRootDir,
      collector,
      at: PROMPT_AT - seconds(5),
      payload: {
        ...base,
        hook_event_name: "SessionStart",
        source: "startup",
        model: "claude-synthetic-opus-9",
      },
    });
    await runCallback({
      stateRootDir,
      collector,
      at: PROMPT_AT,
      payload: {
        ...base,
        hook_event_name: "UserPromptSubmit",
        prompt_id: "prompt-1",
        prompt: "synthetic prompt",
      },
    });
    await appendFile(
      transcript,
      `${[
        record(PROMPT_AT, {
          type: "user",
          message: { role: "user", content: "Synthetic placeholder prompt." },
        }),
        // Request 1, written as two records (a thinking block, then a tool call).
        assistant(PROMPT_AT + seconds(20), "one", {
          input_tokens: 10,
          output_tokens: 5,
          cache_read_input_tokens: 1_000,
        }),
        assistant(PROMPT_AT + seconds(30), "one", {
          input_tokens: 10,
          output_tokens: 50,
          cache_read_input_tokens: 1_000,
        }),
        toolResult(RUN_FINISHED_AT - seconds(10)),
        // Request 2: answered just before the run finished.
        assistant(RUN_FINISHED_AT - seconds(1), "two", {
          input_tokens: 20,
          output_tokens: 60,
          cache_creation_input_tokens: 300,
          cache_creation: { ephemeral_5m_input_tokens: 80, ephemeral_1h_input_tokens: 220 },
        }),
        toolResult(RUN_FINISHED_AT + seconds(60)),
        // Request 3: after the run, before the stop.
        assistant(STOP_AT - seconds(5), "three", {
          input_tokens: 30,
          output_tokens: 70,
        }),
      ].join("\n")}\n`,
    );
    await runCallback({
      stateRootDir,
      collector,
      at: STOP_AT,
      payload: {
        ...base,
        hook_event_name: "Stop",
        prompt_id: "prompt-1",
        stop_hook_active: false,
      },
    });

    const spans = generationSpans(collector);
    const withUsage = spans.filter(
      (span) => span.attributes["gen_ai.usage.input_tokens"] !== undefined,
    );
    const turn = spans.filter(
      (span) => span.attributes["gen_ai.usage.input_tokens"] === undefined,
    );

    // The turn still covers prompt to stop, and carries no tokens of its own.
    expect(turn).toHaveLength(1);
    expect(turn[0]?.startMillis).toBe(PROMPT_AT);
    expect(turn[0]?.endMillis).toBe(STOP_AT);

    const byEnd = [...withUsage].sort((a, b) => a.endMillis - b.endMillis);
    expect(byEnd.map((span) => [span.startMillis, span.endMillis])).toEqual([
      [PROMPT_AT, PROMPT_AT + seconds(30)],
      [RUN_FINISHED_AT - seconds(10), RUN_FINISHED_AT - seconds(1)],
      [RUN_FINISHED_AT + seconds(60), STOP_AT - seconds(5)],
    ]);
    // Inclusive input (uncached + cache read + cache write), per request, once each.
    expect(
      byEnd.map((span) => span.attributes["gen_ai.usage.input_tokens"]),
    ).toEqual([1_010, 320, 30]);
    expect(
      byEnd.map((span) => span.attributes["gen_ai.usage.output_tokens"]),
    ).toEqual([50, 60, 70]);
    const oneHour = "otelhook.usage.cache_creation.ephemeral_1h.input_tokens";
    expect(byEnd.map((span) => span.attributes[oneHour])).toEqual([undefined, 220, undefined]);
    expect(byEnd[1]?.attributes["gen_ai.usage.cache_creation.input_tokens"]).toBe(300);
    expect(turn[0]?.attributes[oneHour]).toBeUndefined();
    for (const span of byEnd) {
      expect(span.attributes["otelhook.usage.temporality"]).toBe("delta");
      expect(span.attributes["otelhook.usage.partial"]).toBe(false);
      expect(span.attributes["gen_ai.response.model"]).toBe(
        "claude-synthetic-opus-9",
      );
      expect(span.name).toBe("generation claude-synthetic-opus-9");
    }
    const ids = byEnd.map((span) => span.attributes["otelhook.generation.id"]);
    expect(
      new Set([...ids, turn[0]?.attributes["otelhook.generation.id"]]).size,
    ).toBe(4);

    // What a receiver booking by end time counts for the run: the first two requests.
    const beforeRun = byEnd.filter((span) => span.endMillis <= RUN_FINISHED_AT);
    expect(
      beforeRun.reduce(
        (sum, span) =>
          sum + Number(span.attributes["gen_ai.usage.output_tokens"]),
        0,
      ),
    ).toBe(110);
  });
});
