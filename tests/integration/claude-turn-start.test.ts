import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { DEFAULT_CONFIG, DEFAULT_EXPORTER_POLICY, DEFAULT_METRICS_POLICY } from "../../src/config/schema.js";
import { createHookRuntime } from "../../src/integration/hook-runtime.js";
import { createClaudeCodeAdapter } from "../../src/providers/claude/adapter.js";
import { createProviderRegistry } from "../../src/providers/registry.js";
import { createFixedClock } from "../../src/runtime/clock.js";
import { startCapturingCollector, type CapturingCollector } from "../helpers/collector.js";
import { decodeAllExportedSpans, type DecodedSpan } from "../helpers/otlp.js";

/**
 * Issue #80: a Claude Code turn's generation span covers the turn.
 *
 * Claude Code reports a turn's generation only at `Stop`, so before this the span
 * opened a millisecond before it closed. The turn began at `UserPromptSubmit`,
 * which a separate, earlier hook process sees; each "process" here is a fresh
 * runtime over a shared state directory. Payloads are synthetic, with test-only
 * session ids and paths.
 */

const T0 = 1_800_000_000_000;
const T1 = T0 + 7 * 60_000;
const CWD = "/workspace/turn-start-demo";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const withStateRoot = async (): Promise<string> => {
  const dir = await mkdtemp(path.join(tmpdir(), "otel-hook-turn-start-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

const withCollector = async (): Promise<CapturingCollector> => {
  const collector = await startCapturingCollector();
  cleanups.push(() => collector.close());
  return collector;
};

/** One short-lived hook process handling one callback at wall-clock `at`. */
const runCallback = async (options: {
  readonly stateRootDir: string;
  readonly collector: CapturingCollector;
  readonly metrics: boolean;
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
        metrics: { ...DEFAULT_METRICS_POLICY, enabled: options.metrics },
      },
      detection: { ...DEFAULT_CONFIG.detection, minimumConfidence: "weak" },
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

const prompt = (sessionId: string): Record<string, unknown> => ({
  hook_event_name: "UserPromptSubmit",
  session_id: sessionId,
  cwd: CWD,
  prompt_id: "prompt-1",
  prompt: "synthetic prompt",
});

const stop = (sessionId: string, overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> => ({
  hook_event_name: "Stop",
  session_id: sessionId,
  cwd: CWD,
  prompt_id: "prompt-1",
  usage: { input_tokens: 100, output_tokens: 20 },
  ...overrides,
});

const generationSpans = (collector: CapturingCollector): readonly DecodedSpan[] =>
  decodeAllExportedSpans(collector.bodiesFor("/v1/traces")).filter(
    (span) => span.attributes["gen_ai.operation.name"] === "chat",
  );

describe("Claude Code generation span timing (issue #80)", () => {
  it.each([
    { label: "traces only", metrics: false },
    { label: "with a metric destination", metrics: true },
  ])("starts the turn's generation at its prompt and ends it at Stop ($label)", async ({ metrics }) => {
    const stateRootDir = await withStateRoot();
    const collector = await withCollector();
    const sessionId = `ses-turn-start-${metrics ? "metrics" : "traces"}`;

    await runCallback({ stateRootDir, collector, metrics, at: T0, payload: prompt(sessionId) });
    await runCallback({ stateRootDir, collector, metrics, at: T1, payload: stop(sessionId) });

    const spans = generationSpans(collector);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.startMillis).toBe(T0);
    expect(spans[0]?.endMillis).toBe(T1);
    if (metrics) {
      expect(collector.bodiesFor("/v1/metrics").length).toBeGreaterThan(0);
    }
  });

  it("keeps the Stop-time start when no prompt of the session was recorded", async () => {
    const stateRootDir = await withStateRoot();
    const collector = await withCollector();

    await runCallback({ stateRootDir, collector, metrics: false, at: T1, payload: stop("ses-no-prompt") });

    const spans = generationSpans(collector);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.startMillis).toBe(T1);
    expect(spans[0]?.endMillis).toBe(T1);
  });

  it("does not start a hook-continued stop at the prompt it never began at", async () => {
    const stateRootDir = await withStateRoot();
    const collector = await withCollector();
    const sessionId = "ses-continued-stop";

    await runCallback({ stateRootDir, collector, metrics: false, at: T0, payload: prompt(sessionId) });
    await runCallback({
      stateRootDir,
      collector,
      metrics: false,
      at: T1,
      payload: stop(sessionId, { stop_hook_active: true }),
    });

    const spans = generationSpans(collector);
    expect(spans).toHaveLength(1);
    expect(spans[0]?.startMillis).toBe(T1);
  });
});
