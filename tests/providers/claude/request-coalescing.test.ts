import { describe, expect, it } from "vitest";

import { coalesceUsageRequests, sumClaudeUsage } from "../../../src/providers/claude/requests.js";
import type { ClaudeUsageRequest } from "../../../src/providers/claude/schema.js";

const request = (index: number, model = "m-1"): ClaudeUsageRequest => ({
  id: `msg_${String(index)}`,
  model,
  usage: { input_tokens: index, output_tokens: 1, cache_read_input_tokens: 2 },
  started_at: 1_000 * index,
  ended_at: 1_000 * index + 500,
});

describe("coalesceUsageRequests (issue #82)", () => {
  it("keeps an exact TTL split across merged writes and omits an incomplete split", () => {
    const base = { input_tokens: 1, output_tokens: 2 };
    const mixed = {
      ...base,
      cache_creation_input_tokens: 7,
      cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 4 },
    };
    const hourly = { ...base, cache_creation: { ephemeral_1h_input_tokens: 6 } };
    const merged = coalesceUsageRequests([{ usage: mixed }, { usage: base }, { usage: hourly }], 1);
    expect(merged[0]?.usage).toMatchObject({
      cache_creation_input_tokens: 13,
      cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 10 },
    });
    for (const unknown of [{ ...base, cache_creation_input_tokens: 3 }, { ...mixed, cache_creation_input_tokens: 5 }]) {
      const total = sumClaudeUsage([mixed, unknown]);
      expect(total.cache_creation_input_tokens).toBe(7 + unknown.cache_creation_input_tokens);
      expect(total.cache_creation).toBeUndefined();
    }
  });

  it("keeps requests within the bound as they are", () => {
    const requests = [request(1), request(2)];
    expect(coalesceUsageRequests(requests, 2)).toBe(requests);
  });

  it("merges consecutive runs past the bound, keeping every token and the span of time", () => {
    const requests = Array.from({ length: 10 }, (_, index) => request(index));
    const merged = coalesceUsageRequests(requests, 3);
    expect(merged).toHaveLength(3);
    expect(sumClaudeUsage(merged.map((entry) => entry.usage))).toEqual(
      sumClaudeUsage(requests.map((entry) => entry.usage)),
    );
    expect(merged[0]).toMatchObject({ id: "msg_0..msg_3#4", model: "m-1", started_at: 0, ended_at: 3_500 });
    expect(merged[2]).toMatchObject({ started_at: 8_000, ended_at: 9_500 });
    // Deterministic, so a run read again gets the same id.
    expect(coalesceUsageRequests(requests, 3)).toEqual(merged);
  });

  it("names the last request's model for a run that mixed models", () => {
    const merged = coalesceUsageRequests([request(1, "m-1"), request(2, "m-2"), request(3, "m-2")], 1);
    expect(merged).toEqual([expect.objectContaining({ model: "m-2" })]);
  });

  it("never returns fewer than one generation", () => {
    expect(coalesceUsageRequests([request(1), request(2)], 0)).toHaveLength(1);
  });
});
