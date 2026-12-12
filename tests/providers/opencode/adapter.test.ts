/**
 * OpenCode-specific mapping: usage folding, cost, outcomes, and tool kinds.
 * Generic adapter behaviour is covered by tests/providers/conformance.test.ts.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import type { CanonicalEvent } from "../../../src/model/events.js";
import { createOpencodeAdapter } from "../../../src/providers/opencode/adapter.js";
import { inferOpencodeToolKind } from "../../../src/providers/opencode/tool-kind.js";
import { normalizeOpencodeUsage } from "../../../src/providers/opencode/usage.js";
import { createTestHook } from "../../../src/testing/index.js";

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(`fixtures/contracts/opencode/${name}.json`, "utf8")) as Record<string, unknown>;

const run = async (...payloads: unknown[]): Promise<readonly CanonicalEvent[]> => {
  const harness = createTestHook({
    adapters: [createOpencodeAdapter()],
    config: { detection: { minimumConfidence: "exact", allowedProviderIds: ["opencode"] } },
  });
  for (const payload of payloads) {
    await harness.hook.ingest({ payload, transport: "hook-stdin", providerHint: "opencode" });
  }
  await harness.hook.flush();
  return harness.sink.events();
};

describe("opencode usage", () => {
  it("folds OpenCode's disjoint cache and reasoning buckets into inclusive totals", () => {
    const { usage, warnings } = normalizeOpencodeUsage({
      input: 1200,
      output: 300,
      reasoning: 80,
      cache: { read: 4000, write: 500 },
    });
    expect(warnings).toEqual([]);
    expect(usage).toMatchObject({
      temporality: "delta",
      inputTokens: 5700,
      cachedInputTokens: 4000,
      cacheCreationInputTokens: 500,
      outputTokens: 380,
      reasoningOutputTokens: 80,
    });
  });
});

describe("opencode generation.end", () => {
  it("carries model, vendor, stop reason, usage, and OpenCode's own USD cost", async () => {
    const [event] = await run(fixture("generation-ended-step"));
    expect(event).toMatchObject({
      type: "generation.end",
      model: { modelId: "claude-sonnet-5-5", vendor: "anthropic" },
      outcome: "ok",
      stopReason: "tool-calls",
      usage: { inputTokens: 5700, outputTokens: 380 },
      cost: { currency: "USD", amount: 0.0123, source: "provider-reported" },
    });
  });

  it("reports a failed step as an error without usage, and falls back to the session's model", async () => {
    const events = await run(fixture("session-created-v2"), fixture("generation-ended-failed"));
    const generation = events.find((event) => event.type === "generation.end");
    expect(generation).toMatchObject({ outcome: "error", model: { modelId: "claude-sonnet-5-5" } });
    expect(generation).not.toHaveProperty("usage");
  });

  it("uses the unknown sentinel when no model was ever reported", async () => {
    const [event] = await run(fixture("generation-ended-failed"));
    expect(event).toMatchObject({ model: { modelId: "unknown" } });
  });
});

describe("opencode tools", () => {
  it("pairs start and end on the OpenCode call id", async () => {
    const [start, end] = await run(fixture("tool-started-bash"), fixture("tool-ended-completed"));
    expect(start).toMatchObject({ type: "tool.start", toolName: "bash", toolKind: "execute" });
    expect(end).toMatchObject({ type: "tool.end", outcome: "ok" });
    expect(start?.type === "tool.start" && end?.type === "tool.end" && start.toolCallId === end.toolCallId).toBe(true);
  });

  it("classifies built-in tools and never guesses for the rest", () => {
    expect(inferOpencodeToolKind("subagent")).toBe("delegate");
    expect(inferOpencodeToolKind("task")).toBe("delegate");
    expect(inferOpencodeToolKind("webfetch")).toBe("network");
    expect(inferOpencodeToolKind("github_search")).toBe("unknown");
    expect(inferOpencodeToolKind("__proto__")).toBe("unknown");
  });
});

describe("opencode detection", () => {
  it("rejects an envelope from a future bridge version instead of misreading it", () => {
    const adapter = createOpencodeAdapter();
    const detection = adapter.detect(
      { payload: { ...fixture("tool-started-bash"), bridgeVersion: 2 }, transport: "hook-stdin", environment: {} },
      // detect ignores the context
      undefined as never,
    );
    expect(detection.confidence).toBe("weak");
  });
});
