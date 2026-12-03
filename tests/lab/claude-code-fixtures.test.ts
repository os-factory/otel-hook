/**
 * The agent lab's Claude Code golden fixtures (fixtures/lab/claude-code/), read
 * back the way a receiver would: decode every captured OTLP body and check its
 * request generations against the mock's request log beside it.
 *
 * The lab (`npm run lab:claude -- --write-fixtures`) writes them only from a
 * run that passed; this keeps them consistent with each other and with the id
 * and usage contract (docs/claude-code-usage-contract.md, finding 8) when
 * nothing runs Claude Code.
 */
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { createDeterministicIdGenerator } from "../../src/index.js";
import { decodeExportedSpans, type DecodedSpan } from "../helpers/otlp.js";

const DIR = path.resolve(import.meta.dirname, "..", "..", "fixtures", "lab", "claude-code");

type Usage = { input: number; output: number; cacheRead: number; cacheCreation: number };

type OtlpFixture = {
  format: string;
  scenario: string;
  protocol: string;
  requests: { path: string; signal: string; contentType: string; bytes: number; bodyBase64: string }[];
};

type RequestsFixture = {
  format: string;
  scenario: string;
  sessions: { sessionId: string }[];
  requests: {
    messageId: string;
    model: string;
    usage: {
      input_tokens: number;
      output_tokens: number;
      cache_read_input_tokens: number;
      cache_creation_input_tokens: number;
    };
  }[];
  expectedGenerations: {
    generationId: string;
    sessionId: string;
    requestId: string;
    merged: number;
    model: string;
    usage: Usage;
  }[];
  totals: { mock: Usage };
};

const scenarios = async (): Promise<string[]> =>
  (await readdir(DIR))
    .filter((name) => name.endsWith(".requests.json"))
    .map((name) => name.replace(/\.requests\.json$/, ""))
    .sort();

const load = async (scenario: string) => ({
  otlp: JSON.parse(await readFile(path.join(DIR, `${scenario}.otlp.json`), "utf8")) as OtlpFixture,
  log: JSON.parse(await readFile(path.join(DIR, `${scenario}.requests.json`), "utf8")) as RequestsFixture,
});

const usageOf = (span: DecodedSpan): Usage => ({
  input: Number(span.attributes["gen_ai.usage.input_tokens"]),
  output: Number(span.attributes["gen_ai.usage.output_tokens"]),
  cacheRead: Number(span.attributes["gen_ai.usage.cache_read.input_tokens"]),
  cacheCreation: Number(span.attributes["gen_ai.usage.cache_creation.input_tokens"]),
});

const add = (a: Usage, b: Usage): Usage => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheCreation: a.cacheCreation + b.cacheCreation,
});

const ZERO: Usage = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };

const ids = createDeterministicIdGenerator();

describe("agent lab fixtures: Claude Code", async () => {
  const names = await scenarios();

  it("has one scenario per lab scenario", () => {
    expect(names.length).toBeGreaterThanOrEqual(9);
  });

  describe.each(names)("%s", (scenario) => {
    it("replays to one generation per mock request, with its exact usage, and nothing else with usage", async () => {
      const { otlp, log } = await load(scenario);
      expect(otlp.format).toBe("otel-hook.lab-otlp/v1");
      expect(log.format).toBe("otel-hook.lab-requests/v1");
      const spans = otlp.requests
        .filter((request) => request.path === "/v1/traces")
        .flatMap((request) => {
          const body = Buffer.from(request.bodyBase64, "base64");
          expect(body.length).toBe(request.bytes);
          return decodeExportedSpans(body);
        });
      const withUsage = spans.filter(
        (span) => span.name.startsWith("generation") && span.attributes["gen_ai.usage.input_tokens"] !== undefined,
      );

      // Exactly the generations the request log says, once each.
      const byId = new Map(withUsage.map((span) => [String(span.attributes["otelhook.generation.id"]), span]));
      expect(byId.size).toBe(withUsage.length);
      expect([...byId.keys()].sort()).toEqual(log.expectedGenerations.map((entry) => entry.generationId).sort());

      for (const entry of log.expectedGenerations) {
        // The id is derived from the session and the request's message id (or a merged run's).
        expect(ids.newOpaqueId(["claude-request", entry.sessionId, entry.requestId])).toBe(entry.generationId);
        const span = byId.get(entry.generationId);
        expect(span, entry.requestId).toBeDefined();
        if (span === undefined) continue;
        expect(usageOf(span)).toEqual(entry.usage);
        expect(span.attributes["gen_ai.response.model"]).toBe(entry.model);
        expect(span.attributes["otelhook.usage.temporality"]).toBe("delta");
        expect(span.attributes["otelhook.usage.partial"]).toBe(false);
        expect(span.attributes["otelhook.session.id"]).toBe(entry.sessionId);
      }

      // Every token the mock served, once: input folds cache reads and writes in.
      const served = log.requests.reduce<Usage>(
        (sum, request) =>
          add(sum, {
            input:
              request.usage.input_tokens +
              request.usage.cache_read_input_tokens +
              request.usage.cache_creation_input_tokens,
            output: request.usage.output_tokens,
            cacheRead: request.usage.cache_read_input_tokens,
            cacheCreation: request.usage.cache_creation_input_tokens,
          }),
        ZERO,
      );
      expect(withUsage.reduce((sum, span) => add(sum, usageOf(span)), ZERO)).toEqual(served);
      expect(log.totals.mock).toMatchObject(served);
    });
  });
});
