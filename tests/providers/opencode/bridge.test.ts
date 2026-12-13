/**
 * The OpenCode bridge plugin (integrations/opencode/otel-hook-bridge.js),
 * driven through fakes of both OpenCode plugin APIs, and every envelope it
 * produces replayed through the real adapter — so the bridge and the adapter
 * cannot drift apart without a failing test.
 *
 * Fake host events use the shapes recorded in docs/providers/opencode.md
 * (V1 1.19.6, V2 2.5.1). All values are synthetic.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import bridgePlugin, {
  createCommandSender,
  createV1Hooks,
  setupV2,
  type BridgeEnvelope,
} from "../../../integrations/opencode/otel-hook-bridge.js";
import { createOpencodeAdapter } from "../../../src/providers/opencode/adapter.js";
import { createTestHook } from "../../../src/testing/index.js";

const NOW = 1_765_000_000_000;

const collect = () => {
  const sent: BridgeEnvelope[] = [];
  return { sent, send: (envelope: BridgeEnvelope): void => void sent.push(envelope), now: (): number => NOW };
};

/** Replay envelopes through the real adapter, as `otel-hook run --provider opencode` would. */
const replay = async (envelopes: readonly unknown[]) => {
  const harness = createTestHook({
    adapters: [createOpencodeAdapter()],
    config: { detection: { minimumConfidence: "exact", allowedProviderIds: ["opencode"] } },
  });
  const outcomes = [];
  for (const payload of envelopes) {
    outcomes.push(await harness.hook.ingest({ payload, transport: "hook-stdin", providerHint: "opencode" }));
  }
  await harness.hook.flush();
  return { outcomes, events: harness.sink.events() };
};

const asyncStream = async function* (events: readonly unknown[]): AsyncGenerator<unknown> {
  for (const event of events) {
    await Promise.resolve();
    yield event;
  }
};

describe("opencode bridge: V1 plugin API", () => {
  const hooksFor = (sink: ReturnType<typeof collect>) =>
    createV1Hooks({ directory: "/workspace/demo-repo" }, { send: sink.send, now: sink.now });

  it("forwards a session, prompt, tool pair, generation, and compaction as valid envelopes", async () => {
    const sink = collect();
    const hooks = hooksFor(sink);
    const call = (name: string, ...args: unknown[]): Promise<void> =>
      (hooks[name] as (...a: unknown[]) => Promise<void>)(...args);

    await call("event", {
      event: {
        type: "session.created",
        properties: {
          sessionID: "ses_v1",
          info: { id: "ses_v1", version: "1.19.6", agent: "build", time: { created: NOW - 10 } },
        },
      },
    });
    await call(
      "chat.message",
      { sessionID: "ses_v1", messageID: "msg_user_1" },
      { message: { id: "msg_user_1" }, parts: [{ type: "text", text: "Synthetic prompt." }, { type: "file" }] },
    );
    await call("tool.execute.before", { tool: "bash", sessionID: "ses_v1", callID: "call_1" }, { args: { command: "ls" } });
    await call(
      "tool.execute.after",
      { tool: "bash", sessionID: "ses_v1", callID: "call_1", args: {} },
      { title: "ls", output: "a\nb", metadata: {} },
    );
    const assistant = {
      id: "msg_asst_1",
      sessionID: "ses_v1",
      role: "assistant",
      modelID: "claude-sonnet-5-5",
      providerID: "anthropic",
      cost: 0.02,
      finish: "stop",
      tokens: { total: 999, input: 100, output: 40, reasoning: 10, cache: { read: 300, write: 50 } },
    };
    // message.updated fires at creation, per step, and on completion.
    await call("event", { event: { type: "message.updated", properties: { info: { ...assistant, time: { created: NOW } } } } });
    await call("event", {
      event: { type: "message.updated", properties: { info: { ...assistant, time: { created: NOW, completed: NOW + 5 } } } },
    });
    await call("event", {
      event: { type: "message.updated", properties: { info: { ...assistant, time: { created: NOW, completed: NOW + 6 } } } },
    });
    await call("event", { event: { type: "session.compacted", properties: { sessionID: "ses_v1" } } });

    expect(sink.sent.map((envelope) => envelope.event)).toEqual([
      "session.created",
      "prompt.submitted",
      "tool.started",
      "tool.ended",
      "generation.ended",
      "compaction.ended",
    ]);
    for (const envelope of sink.sent) {
      expect(envelope).toMatchObject({ bridge: "otel-hook/opencode", bridgeVersion: 1, opencode: { line: "v1", version: "1.19.6" } });
    }
    const generation = sink.sent.find((envelope) => envelope.event === "generation.ended");
    expect(generation).toMatchObject({
      messageID: "msg_asst_1",
      model: { id: "claude-sonnet-5-5", providerID: "anthropic" },
      occurredAt: NOW + 5,
      tokens: { input: 100, output: 40, reasoning: 10, cache: { read: 300, write: 50 } },
    });
    expect(generation).not.toHaveProperty("tokens.total");
    expect(sink.sent[1]).toMatchObject({ text: "Synthetic prompt.", messageID: "msg_user_1" });

    const { outcomes, events } = await replay(sink.sent);
    expect(outcomes.map((outcome) => outcome.attribution)).toEqual(Array(6).fill("attributed"));
    expect(events.map((event) => event.type)).toEqual([
      "session.start",
      "prompt.submitted",
      "tool.start",
      "tool.end",
      "generation.end",
      "compaction.performed",
    ]);
  });

  it("reports a failed tool call from the part update, since tool.execute.after fires only on success", async () => {
    const sink = collect();
    const hooks = hooksFor(sink);
    const event = hooks.event as (input: unknown) => Promise<void>;
    for (const status of ["pending", "running", "error"]) {
      await event({
        event: {
          type: "message.part.updated",
          properties: {
            part: {
              type: "tool",
              sessionID: "ses_v1",
              messageID: "msg_asst_1",
              callID: "call_2",
              tool: "read",
              state: { status, input: {}, error: "synthetic failure", time: { start: NOW, end: NOW + 3 } },
            },
          },
        },
      });
    }
    expect(sink.sent).toHaveLength(1);
    expect(sink.sent[0]).toMatchObject({ event: "tool.ended", status: "error", error: "synthetic failure", occurredAt: NOW + 3 });
    const { events } = await replay(sink.sent);
    expect(events[0]).toMatchObject({ type: "tool.end", outcome: "error" });
  });

  it("ignores unrelated and malformed events without throwing", async () => {
    const sink = collect();
    const hooks = hooksFor(sink);
    const event = hooks.event as (input: unknown) => Promise<void>;
    await event({});
    await event({ event: null });
    await event({ event: { type: "message.updated", properties: { info: { role: "user", time: { completed: NOW } } } } });
    await event({ event: { type: "file.edited", properties: { file: "x" } } });
    await event({ event: { type: "session.created", properties: {} } });
    expect(sink.sent).toEqual([]);
  });
});

describe("opencode bridge: V2 plugin API", () => {
  type Handler = (event: unknown) => void;

  const fakeContext = (events: readonly unknown[]) => {
    const toolHooks = new Map<string, Handler>();
    const sessionHooks = new Map<string, Handler>();
    let subscribedTypes: readonly string[] = [];
    const ctx = {
      app: { name: "opencode", version: "2.5.1", channel: "latest" },
      location: { directory: "/workspace/demo-repo" },
      options: {},
      tool: { hook: (name: string, cb: Handler): Promise<void> => Promise.resolve(void toolHooks.set(name, cb)) },
      session: { hook: (name: string, cb: Handler): Promise<void> => Promise.resolve(void sessionHooks.set(name, cb)) },
      event: {
        subscribe: (options: { types: readonly string[] }): AsyncGenerator<unknown> => {
          subscribedTypes = options.types;
          return asyncStream(events);
        },
      },
    };
    return { ctx, toolHooks, sessionHooks, subscribedTypes: (): readonly string[] => subscribedTypes };
  };

  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 10));

  it("maps hooks and subscribed events, carrying the step's model to its end", async () => {
    const sink = collect();
    const fake = fakeContext([
      {
        id: "evt_1",
        type: "session.created",
        created: NOW,
        data: { sessionID: "ses_v2", version: "2.5.1", agent: "build", model: { id: "gpt-6", providerID: "openai" } },
      },
      {
        id: "evt_2",
        type: "session.step.started",
        created: NOW + 1,
        data: { sessionID: "ses_v2", assistantMessageID: "msg_a", agent: "build", model: { id: "gpt-6", providerID: "openai" }, started: NOW + 1 },
      },
      {
        id: "evt_3",
        type: "session.step.ended",
        created: NOW + 9,
        data: {
          sessionID: "ses_v2",
          assistantMessageID: "msg_a",
          finish: "stop",
          cost: 0.5,
          tokens: { input: 10, output: 20, reasoning: 5, cache: { read: 0, write: 0 } },
        },
      },
      {
        id: "evt_4",
        type: "session.step.failed",
        created: NOW + 12,
        data: { sessionID: "ses_v2", assistantMessageID: "msg_b", error: { type: "rate_limit", message: "secret detail" } },
      },
      { id: "evt_5", type: "session.compaction.ended", created: NOW + 20, data: { sessionID: "ses_v2", reason: "manual", text: "summary" } },
    ]);
    const cleanup = await setupV2(fake.ctx, { send: sink.send, now: sink.now });
    fake.toolHooks.get("execute.before")?.({ tool: "edit", sessionID: "ses_v2", id: "call_9", input: { path: "a.ts" } });
    fake.toolHooks.get("execute.after")?.({
      tool: "edit",
      sessionID: "ses_v2",
      id: "call_9",
      input: {},
      status: "error",
      error: { message: "synthetic edit failure" },
    });
    fake.sessionHooks.get("prompt")?.({ sessionID: "ses_v2", messageID: "msg_u", prompt: { parts: [{ type: "text", text: "Hi" }] } });
    await settle();
    cleanup();

    expect(fake.subscribedTypes()).toContain("session.step.ended");
    const byEvent = (name: string): BridgeEnvelope[] => sink.sent.filter((envelope) => envelope.event === name);
    expect(byEvent("generation.ended")).toEqual([
      expect.objectContaining({ messageID: "msg_a", model: { id: "gpt-6", providerID: "openai" }, finish: "stop", cost: 0.5 }),
      expect.objectContaining({ messageID: "msg_b", errorType: "rate_limit" }),
    ]);
    expect(JSON.stringify(sink.sent)).not.toContain("secret detail");
    expect(byEvent("tool.ended")[0]).toMatchObject({ status: "error", error: "synthetic edit failure" });
    expect(byEvent("prompt.submitted")[0]).toMatchObject({ text: "Hi" });
    expect(byEvent("compaction.ended")[0]).toMatchObject({ reason: "manual" });
    for (const envelope of sink.sent) {
      expect(envelope).toMatchObject({ opencode: { line: "v2", version: "2.5.1" }, directory: "/workspace/demo-repo" });
    }

    const { outcomes } = await replay(sink.sent);
    for (const outcome of outcomes) {
      expect(outcome.attribution).toBe("attributed");
      expect(outcome.diagnostics.map((info) => info.code)).not.toContain("schema-validation-failed");
    }
  });

  it("survives a context with no domains at all", async () => {
    const sink = collect();
    const cleanup = await setupV2({}, { send: sink.send });
    cleanup();
    expect(sink.sent).toEqual([]);
  });
});

describe("opencode bridge: transport and entry points", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("writes one envelope to the command's stdin", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "otel-hook-bridge-"));
    dirs.push(dir);
    const out = path.join(dir, "stdin.json");
    const script = path.join(dir, "capture.mjs");
    writeFileSync(
      script,
      `import { writeFileSync } from "node:fs";\nlet data = "";\nprocess.stdin.on("data", (chunk) => (data += chunk));\n` +
        `process.stdin.on("end", () => writeFileSync(${JSON.stringify(out)}, data));\n`,
    );
    createCommandSender(`${process.execPath} ${script}`)({
      bridge: "otel-hook/opencode",
      bridgeVersion: 1,
      event: "compaction.ended",
      sessionID: "ses_t",
      occurredAt: NOW,
    });
    for (let attempt = 0; attempt < 100; attempt += 1) {
      try {
        expect(JSON.parse(readFileSync(out, "utf8"))).toMatchObject({ event: "compaction.ended", sessionID: "ses_t" });
        return;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    expect.fail("the command never received the envelope");
  });

  it("swallows a missing binary instead of failing the agent", () => {
    const send = createCommandSender("otel-hook-binary-that-does-not-exist-anywhere run");
    expect(() => send({ bridge: "otel-hook/opencode", bridgeVersion: 1, event: "x", sessionID: "s", occurredAt: 0 })).not.toThrow();
  });

  it("exposes a V1 server and a V2 setup from one default export, and can be disabled", async () => {
    expect(typeof bridgePlugin.server).toBe("function");
    expect(typeof bridgePlugin.setup).toBe("function");
    process.env.OTEL_HOOK_OPENCODE_DISABLED = "1";
    try {
      expect(await bridgePlugin.server({ directory: "/workspace/x" })).toEqual({});
      expect(await bridgePlugin.setup({})).toBeUndefined();
    } finally {
      delete process.env.OTEL_HOOK_OPENCODE_DISABLED;
    }
  });

  it("is plain ESM that Node can load without this repository's toolchain", () => {
    const result = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", // A file URL, not a path: Windows ESM rejects a bare `C:\` specifier.
        `import(${JSON.stringify(pathToFileURL(path.resolve("integrations/opencode/otel-hook-bridge.js")).href)}).then((m) => console.log(typeof m.default.setup))`],
      { encoding: "utf8" },
    );
    expect(result.stdout.trim()).toBe("function");
  });
});
