import { normalizeUsage, type CanonicalUsage } from "../../model/index.js";
import type { OpencodeTokens } from "./payload.js";

export type OpencodeUsageNormalization = {
  readonly usage?: CanonicalUsage;
  readonly warnings: readonly string[];
};

/**
 * Normalize OpenCode's per-step token counters into canonical usage.
 *
 * OpenCode splits its counters into disjoint buckets in both lines (V2
 * `session/usage.ts` `tokens()`, V1 `session/session.ts` `getUsage`):
 *
 * - `input` is *non-cached* input: cache reads and cache writes are subtracted
 *   out and reported separately as `cache.read` / `cache.write`;
 * - `output` is *visible* output: reasoning is subtracted out and reported as
 *   `reasoning`.
 *
 * Canonical usage is inclusive, so both are folded back in:
 * `inputTokens = input + cache.read + cache.write` with `cache.read` as the
 * cached subset and `cache.write` as cache creation counted inside that input
 * (`included-in-input`, which is exactly how it was just summed), and
 * `outputTokens = output + reasoning` with `reasoning` as its subset.
 *
 * One snapshot covers one model request (one assistant message), never a
 * running total — OpenCode's running total is a separate event the bridge does
 * not forward — so it is always a `delta`.
 */
export const normalizeOpencodeUsage = (tokens: OpencodeTokens): OpencodeUsageNormalization => {
  const result = normalizeUsage({
    temporality: "delta",
    inputTokens: tokens.input + tokens.cache.read + tokens.cache.write,
    cachedInputTokens: tokens.cache.read,
    cacheCreationInputTokens: tokens.cache.write,
    cacheCreationAccounting: "included-in-input",
    outputTokens: tokens.output + tokens.reasoning,
    reasoningOutputTokens: tokens.reasoning,
  });
  if (result.status === "invalid") {
    return { warnings: result.issues.map((issue) => issue.message) };
  }
  return { usage: result.usage, warnings: result.notes };
};
