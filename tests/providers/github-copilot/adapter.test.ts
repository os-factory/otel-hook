/**
 * GitHub Copilot-specific behaviour: the event comes only from --event, tool
 * edges pair on a digest of name and arguments, subagent events are stamped,
 * and the shipped hook file registers exactly the events it should.
 * Generic adapter behaviour is covered by tests/providers/conformance.test.ts.
 */
import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { createGithubCopilotAdapter } from "../../../src/providers/github-copilot/adapter.js";
import {
  GITHUB_COPILOT_HOOK_EVENT_NAMES,
  GITHUB_COPILOT_REGISTERED_EVENT_NAMES,
} from "../../../src/providers/github-copilot/payload.js";
import { createTestHook } from "../../../src/testing/index.js";

const fixture = (name: string): Record<string, unknown> =>
  JSON.parse(readFileSync(`fixtures/contracts/github-copilot/${name}.json`, "utf8")) as Record<string, unknown>;

const run = async (...calls: { payload: unknown; eventHint?: string }[]) => {
  const harness = createTestHook({
    adapters: [createGithubCopilotAdapter()],
    config: { detection: { minimumConfidence: "weak", allowedProviderIds: ["github-copilot"] } },
  });
  const outcomes = [];
  for (const call of calls) {
    outcomes.push(await harness.hook.ingest({ ...call, transport: "hook-stdin", providerHint: "github-copilot" }));
  }
  await harness.hook.flush();
  return { outcomes, events: harness.sink.events() };
};

const detect = (payload: unknown, eventHint?: string) =>
  createGithubCopilotAdapter().detect(
    { payload, transport: "hook-stdin", environment: {}, ...(eventHint === undefined ? {} : { eventHint }) },
    undefined as never,
  );

describe("github-copilot detection", () => {
  it("needs --event: a camelCase payload alone names no event", () => {
    expect(detect(fixture("preToolUse--bash")).confidence).toBe("none");
    expect(detect(fixture("preToolUse--bash"), "preToolUse")).toMatchObject({
      confidence: "exact",
      sourceEventName: "preToolUse",
    });
  });

  it("is weak when --event names a hook whose fields are missing", () => {
    expect(detect(fixture("sessionStart--startup"), "postToolUse").confidence).toBe("weak");
  });

  it("refuses the snake_case formats, which belong to Claude-shaped protocols", () => {
    const snake = { hook_event_name: "PreToolUse", session_id: "s", timestamp: "2026-12-12T00:00:00Z", tool_name: "Bash" };
    expect(detect(snake, "preToolUse").confidence).toBe("none");
  });

  it("fails parsing with a stated reason when --event is missing", async () => {
    const { outcomes } = await run({ payload: fixture("preToolUse--bash") });
    expect(outcomes[0]?.attribution).not.toBe("attributed");
  });
});

describe("github-copilot tools", () => {
  it("pairs pre and post on a digest of tool name and arguments, key order aside", async () => {
    const pre = fixture("preToolUse--bash");
    const post = { ...fixture("postToolUse--bash"), toolArgs: { command: "echo synthetic" } };
    const { events } = await run({ payload: pre, eventHint: "preToolUse" }, { payload: post, eventHint: "postToolUse" });
    const [start, end] = events;
    expect(start).toMatchObject({ type: "tool.start", toolName: "bash", toolKind: "execute" });
    expect(end).toMatchObject({ type: "tool.end", outcome: "ok" });
    expect(start?.type === "tool.start" && end?.type === "tool.end" && start.toolCallId === end.toolCallId).toBe(true);
  });

  it("reports a failed call as an error", async () => {
    const { events } = await run({ payload: fixture("postToolUseFailure--view"), eventHint: "postToolUseFailure" });
    expect(events[0]).toMatchObject({ type: "tool.end", toolName: "view", outcome: "error" });
  });

  it("stamps events fired inside a subagent with its agentId", async () => {
    const { events } = await run({ payload: fixture("preToolUse--in-subagent"), eventHint: "preToolUse" });
    expect(events[0]).toMatchObject({ type: "tool.start", subagentId: "agent-contract-0001" });
  });
});

describe("github-copilot session edges", () => {
  it("maps sessionEnd reasons", async () => {
    for (const [reason, expected] of [
      ["complete", "completed"],
      ["user_exit", "completed"],
      ["abort", "aborted"],
      ["error", "error"],
      ["timeout", "timeout"],
    ] as const) {
      const { events } = await run({ payload: { ...fixture("sessionEnd--complete"), reason }, eventHint: "sessionEnd" });
      expect(events[0], reason).toMatchObject({ type: "session.end", reason: expected });
    }
  });

  it("ignores the events with nothing honest to map", async () => {
    for (const name of ["agentStop--end-turn", "subagentStart--named", "subagentStop--named", "errorOccurred--model-call"]) {
      const { events, outcomes } = await run({ payload: fixture(name), eventHint: name.slice(0, name.indexOf("--")) });
      expect(events, name).toEqual([]);
      expect(outcomes[0]?.attribution, name).toBe("not-applicable");
    }
  });
});

describe("integrations/github-copilot/otel-hook.json", () => {
  const document = JSON.parse(readFileSync("integrations/github-copilot/otel-hook.json", "utf8")) as {
    version: number;
    hooks: Record<string, { type: string; bash: string; powershell: string; timeoutSec: number }[]>;
  };

  it("is a version-1 hook document registering exactly the registered events", () => {
    expect(document.version).toBe(1);
    expect(Object.keys(document.hooks)).toEqual([...GITHUB_COPILOT_REGISTERED_EVENT_NAMES]);
    for (const event of Object.keys(document.hooks)) {
      expect(GITHUB_COPILOT_HOOK_EVENT_NAMES).toContain(event);
    }
  });

  it("names each event in its own command, on both shells", () => {
    for (const [event, entries] of Object.entries(document.hooks)) {
      expect(entries).toHaveLength(1);
      const [entry] = entries;
      const expected = `otel-hook run --provider github-copilot --event ${event}`;
      expect(entry).toMatchObject({ type: "command", bash: expected, powershell: expected });
    }
  });
});
