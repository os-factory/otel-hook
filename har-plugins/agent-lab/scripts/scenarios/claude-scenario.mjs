/**
 * Claude Code lab scenarios: loading and expansion.
 *
 * A scenario file (`claude-*.json` beside this module) scripts the mock
 * (`threads`), the sessions the lab runs (`sessions`, each a list of turns), and
 * what the lab expects of them. See AGENT-LAB.md for the format.
 *
 * A thread step may be `{ "repeat": n, "step": {...}, "usageStep": {...} }`:
 * `n` copies of `step`, the i-th (from 0) with `usage + i * usageStep`, so every
 * request of a long loop carries distinct counters.
 */

import { readdir, readFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const SCENARIO_DIR = path.dirname(fileURLToPath(import.meta.url));

const USAGE_KEYS = ["input_tokens", "output_tokens", "cache_read_input_tokens", "cache_creation_input_tokens"];

const addUsage = (usage, step, times) =>
  Object.fromEntries(USAGE_KEYS.map((key) => [key, (usage?.[key] ?? 0) + times * (step?.[key] ?? 0)]));

const expandSteps = (steps) =>
  steps.flatMap((entry) => {
    if (typeof entry?.repeat !== "number") {
      return [{ ...entry, usage: addUsage(entry.usage, undefined, 0) }];
    }
    return Array.from({ length: entry.repeat }, (_, index) => ({
      ...entry.step,
      usage: addUsage(entry.step.usage, entry.usageStep, index),
    }));
  });

/** The scenario with every thread's steps expanded; idempotent. */
export const expandScenario = (scenario) => {
  if (scenario.expanded === true) {
    return scenario;
  }
  return {
    ...scenario,
    expanded: true,
    threads: Object.fromEntries(
      Object.entries(scenario.threads ?? {}).map(([name, thread]) => [
        name,
        { ...thread, steps: expandSteps(thread.steps) },
      ]),
    ),
  };
};

/** Every Claude Code token scenario, by id, in a stable order. */
export const loadClaudeScenarios = async () => {
  const names = (await readdir(SCENARIO_DIR)).filter((name) => /^claude-.*\.json$/.test(name)).sort();
  const scenarios = [];
  for (const name of names) {
    const scenario = JSON.parse(await readFile(path.join(SCENARIO_DIR, name), "utf8"));
    scenarios.push(expandScenario(scenario));
  }
  return scenarios;
};
