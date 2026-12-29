#!/usr/bin/env node
/**
 * Scripted Anthropic Messages mock for the Claude Code lab scenarios.
 *
 * The mock is the lab's source of truth for tokens: every model request it
 * serves is logged with the ids, model, usage and timing the lab then expects
 * to find, one generation each, on otel-hook's OTLP output. Nothing here talks
 * to a real model.
 *
 * A scenario scripts one or more **threads**. A request belongs to the thread
 * whose `match` marker appears in its first user message (the session's first
 * prompt, or the prompt a subagent was given), and its **step** is the number of
 * assistant messages already in its history. That makes the mock stateless per
 * request: a tool loop, a resumed session (whose history replays the earlier
 * turns), a subagent and several sessions at once all pick their response from
 * what the request itself carries.
 *
 * Each step's response is a list of content blocks (text, tool_use), its usage
 * (`input_tokens`, `output_tokens`, `cache_read_input_tokens`,
 * `cache_creation_input_tokens`), an optional `delayMs` before the response
 * starts and an optional `blockDelayMs` between content blocks, so the
 * transcript records of one response carry different timestamps.
 *
 * Streaming mirrors the Messages API: `message_start` carries the input-side
 * counters with `output_tokens: 1`, and `message_delta` the final counters.
 * Every response gets a unique `message.id` and a `request-id` header.
 *
 * A request that matches no thread, or runs past its thread's script, is still
 * answered (a short text with zero usage, so the host ends its turn) and logged
 * as `unscripted`: the lab fails on it rather than guessing what it was.
 */

import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { expandScenario } from "./scenarios/claude-scenario.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Tool names Claude Code has used for its subagent tool. */
const AGENT_TOOL_ALIASES = ["Agent", "Task"];

const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

const sleep = (millis) => new Promise((resolve) => setTimeout(resolve, millis));

const readJson = async (req) => {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.trim() === "") {
    return { raw, body: {} };
  }
  try {
    return { raw, body: JSON.parse(raw) };
  } catch {
    return { raw, body: undefined };
  }
};

const textOf = (content) => {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => (block?.type === "text" && typeof block.text === "string" ? block.text : ""))
    .join("\n");
};

const firstUserText = (messages) => {
  const first = messages.find((message) => message?.role === "user");
  return first === undefined ? "" : textOf(first.content);
};

const hasToolResult = (messages) =>
  messages.some(
    (message) => Array.isArray(message?.content) && message.content.some((block) => block?.type === "tool_result"),
  );

const toolNamed = (body, wanted) => {
  const tools = Array.isArray(body?.tools) ? body.tools : [];
  const names = tools.map((tool) => tool?.name).filter((name) => typeof name === "string");
  const candidates = wanted === "Agent" ? AGENT_TOOL_ALIASES : [wanted];
  for (const candidate of candidates) {
    const found = names.find((name) => name.toLowerCase() === candidate.toLowerCase());
    if (found !== undefined) {
      return found;
    }
  }
  return wanted;
};

const substitute = (value, vars) => {
  if (typeof value === "string") {
    return value.replace(/\$\{(\w+)\}/g, (whole, name) => (name in vars ? String(vars[name]) : whole));
  }
  if (Array.isArray(value)) {
    return value.map((entry) => substitute(entry, vars));
  }
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, substitute(entry, vars)]));
  }
  return value;
};

/** Exercise both write prices without changing the scripted total. */
const cacheSplit = (total) => ({
  ephemeral_5m_input_tokens: Math.ceil(total / 2),
  ephemeral_1h_input_tokens: Math.floor(total / 2),
});

const usagePayload = (usage, outputTokens) => ({
  input_tokens: usage.input_tokens,
  cache_creation_input_tokens: usage.cache_creation_input_tokens,
  cache_read_input_tokens: usage.cache_read_input_tokens,
  cache_creation: cacheSplit(usage.cache_creation_input_tokens),
  output_tokens: outputTokens,
  service_tier: "standard",
});

const ZERO_USAGE = Object.freeze({
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
});

const isMessagesPath = (url) => {
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  return pathname.endsWith("/messages") && !pathname.endsWith("/count_tokens");
};

const isCountTokensPath = (url) => (url.pathname.replace(/\/+$/, "") || "/").endsWith("/count_tokens");

const isModelsPath = (url) => {
  const pathname = url.pathname.replace(/\/+$/, "") || "/";
  return pathname === "/v1/models" || pathname === "/models" || pathname.startsWith("/v1/models/");
};

/**
 * Resolve a request to its thread and step.
 *
 * @returns {{ thread?: string, step: number, session?: string, plan?: object }}
 */
const routeRequest = (scenario, messages) => {
  const firstText = firstUserText(messages);
  const step = messages.filter((message) => message?.role === "assistant").length;
  const sessionMatch = /LAB_SESSION_([A-Za-z0-9]+)/.exec(firstText);
  const session = sessionMatch === null ? undefined : sessionMatch[1];
  // The most specific marker wins: a subagent prompt may quote the parent's.
  const threads = Object.entries(scenario.threads)
    .filter(([, thread]) => firstText.includes(thread.match))
    .sort(([, a], [, b]) => b.match.length - a.match.length);
  const matched = threads[0];
  if (matched === undefined) {
    return { step, ...(session === undefined ? {} : { session }) };
  }
  const [name, thread] = matched;
  return {
    thread: name,
    step,
    ...(session === undefined ? {} : { session }),
    ...(thread.steps[step] === undefined ? {} : { plan: thread.steps[step] }),
  };
};

export const startMockServer = async (options) => {
  const scenario = expandScenario(options.scenario);
  const vars = { WIDGET: options.widgetPath, ...(options.vars ?? {}) };
  const logPath = options.logPath;
  const runToken = options.runToken ?? Math.random().toString(36).slice(2, 10);
  /** Every HTTP request (models, count_tokens, messages): transport evidence. */
  const requests = [];
  /** Every `/v1/messages` response served: the lab's source of truth. */
  const served = [];
  let messageCalls = 0;
  let writeChain = Promise.resolve();

  const persistLog = () => {
    if (logPath === undefined) {
      return writeChain;
    }
    writeChain = writeChain
      .then(async () => {
        await mkdir(path.dirname(logPath), { recursive: true });
        await writeFile(logPath, `${served.map((entry) => JSON.stringify(entry)).join("\n")}\n`);
      })
      .catch(() => undefined);
    return writeChain;
  };

  const server = createServer((req, res) => {
    const receivedAtMillis = Date.now();
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
    const write = (status, headers, body) => {
      res.writeHead(status, headers);
      res.end(body);
    };

    if (
      (req.method === "GET" || req.method === "HEAD") &&
      (url.pathname === "/health" || url.pathname === "/api/hello")
    ) {
      write(200, { "content-type": "application/json" }, JSON.stringify({ ok: true }));
      return;
    }
    if (req.method === "GET" && url.pathname === "/requests") {
      write(200, { "content-type": "application/json" }, JSON.stringify(served));
      return;
    }
    if (req.method === "GET" && isModelsPath(url)) {
      requests.push({ method: req.method, path: url.pathname });
      write(
        200,
        { "content-type": "application/json" },
        JSON.stringify({
          data: [
            {
              id: scenario.model,
              type: "model",
              display_name: "Claude Lab Mock",
              created_at: "2026-01-01T00:00:00Z",
            },
          ],
        }),
      );
      return;
    }

    void (async () => {
      const { raw, body } = await readJson(req);
      const messages = Array.isArray(body?.messages) ? body.messages : [];
      requests.push({
        method: req.method,
        path: url.pathname,
        bytes: raw.length,
      });

      if (req.method === "POST" && isCountTokensPath(url)) {
        write(200, { "content-type": "application/json" }, JSON.stringify({ input_tokens: 1 }));
        return;
      }
      if (req.method !== "POST" || !isMessagesPath(url)) {
        write(
          404,
          { "content-type": "application/json" },
          JSON.stringify({
            error: { type: "not_found", message: url.pathname },
          }),
        );
        return;
      }
      if (body === undefined) {
        write(
          400,
          { "content-type": "application/json" },
          JSON.stringify({
            error: { type: "invalid_request_error", message: "invalid json" },
          }),
        );
        return;
      }

      messageCalls += 1;
      const index = messageCalls;
      const route = routeRequest(scenario, messages);
      const plan = route.plan;
      const usage = plan?.usage ?? ZERO_USAGE;
      const model =
        plan?.model ?? (typeof body.model === "string" && body.model.length > 0 ? body.model : scenario.model);
      const messageId = `msg_lab_${runToken}_${String(index).padStart(4, "0")}`;
      const requestId = `req_lab_${runToken}_${String(index).padStart(4, "0")}`;
      const blocks = (plan?.blocks ?? [{ type: "text", text: scenario.unscriptedText ?? "DONE" }]).map(
        (block, blockIndex) =>
          block.type === "tool_use"
            ? {
                type: "tool_use",
                id: `toolu_lab_${runToken}_${String(index)}_${String(blockIndex)}`,
                name: toolNamed(body, block.tool),
                input: substitute(block.input ?? {}, vars),
              }
            : { type: "text", text: substitute(block.text, vars) },
      );
      const stopReason = blocks.some((block) => block.type === "tool_use") ? "tool_use" : "end_turn";
      const entry = {
        index,
        messageId,
        requestId,
        thread: route.thread ?? null,
        step: route.step,
        ...(route.session === undefined ? {} : { session: route.session }),
        scripted: plan !== undefined,
        stream: body.stream === true,
        model,
        requestedModel: typeof body.model === "string" ? body.model : null,
        usage: {
          input_tokens: usage.input_tokens,
          output_tokens: usage.output_tokens,
          cache_read_input_tokens: usage.cache_read_input_tokens,
          cache_creation_input_tokens: usage.cache_creation_input_tokens,
          cache_creation: cacheSplit(usage.cache_creation_input_tokens),
        },
        blocks: blocks.map((block) => (block.type === "tool_use" ? `tool_use:${block.name}` : "text")),
        hadToolResult: hasToolResult(messages),
        messageCount: messages.length,
        receivedAtMillis,
      };
      served.push(entry);

      if ((plan?.delayMs ?? 0) > 0) {
        await sleep(plan.delayMs);
      }
      entry.firstByteAtMillis = Date.now();

      if (body.stream !== true) {
        const json = {
          id: messageId,
          type: "message",
          role: "assistant",
          model,
          content: blocks,
          stop_reason: stopReason,
          stop_sequence: null,
          usage: usagePayload(usage, usage.output_tokens),
        };
        res.writeHead(200, {
          "content-type": "application/json",
          "request-id": requestId,
        });
        res.end(JSON.stringify(json), () => {
          entry.finishedAtMillis = Date.now();
          void persistLog();
        });
        return;
      }

      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        connection: "keep-alive",
        "request-id": requestId,
      });
      const send = (event, data) => new Promise((resolve) => res.write(sse(event, data), () => resolve()));
      await send("message_start", {
        type: "message_start",
        message: {
          id: messageId,
          type: "message",
          role: "assistant",
          content: [],
          model,
          stop_reason: null,
          stop_sequence: null,
          usage: usagePayload(usage, 1),
        },
      });
      for (const [blockIndex, block] of blocks.entries()) {
        if (blockIndex > 0 && (plan?.blockDelayMs ?? 0) > 0) {
          await sleep(plan.blockDelayMs);
        }
        if (block.type === "tool_use") {
          await send("content_block_start", {
            type: "content_block_start",
            index: blockIndex,
            content_block: {
              type: "tool_use",
              id: block.id,
              name: block.name,
              input: {},
            },
          });
          await send("content_block_delta", {
            type: "content_block_delta",
            index: blockIndex,
            delta: {
              type: "input_json_delta",
              partial_json: JSON.stringify(block.input),
            },
          });
        } else {
          await send("content_block_start", {
            type: "content_block_start",
            index: blockIndex,
            content_block: { type: "text", text: "" },
          });
          await send("content_block_delta", {
            type: "content_block_delta",
            index: blockIndex,
            delta: { type: "text_delta", text: block.text },
          });
        }
        await send("content_block_stop", {
          type: "content_block_stop",
          index: blockIndex,
        });
      }
      await send("message_delta", {
        type: "message_delta",
        delta: { stop_reason: stopReason, stop_sequence: null },
        usage: {
          input_tokens: usage.input_tokens,
          cache_creation_input_tokens: usage.cache_creation_input_tokens,
          cache_creation: cacheSplit(usage.cache_creation_input_tokens),
          cache_read_input_tokens: usage.cache_read_input_tokens,
          output_tokens: usage.output_tokens,
        },
      });
      await send("message_stop", { type: "message_stop" });
      res.end(() => {
        entry.finishedAtMillis = Date.now();
        void persistLog();
      });
    })().catch((error) => {
      if (!res.headersSent) {
        write(
          500,
          { "content-type": "application/json" },
          JSON.stringify({
            error: {
              type: "api_error",
              message: error instanceof Error ? error.message : "mock failure",
            },
          }),
        );
      } else {
        res.end();
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("mock server bound to an unexpected address");
  }
  const url = `http://127.0.0.1:${String(address.port)}`;

  return {
    url,
    requests,
    served,
    flush: () => persistLog(),
    close: async () => {
      await persistLog();
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
        server.closeAllConnections?.();
      });
    },
  };
};

const isMain = process.argv[1] === fileURLToPath(import.meta.url);
if (isMain) {
  const { readFile } = await import("node:fs/promises");
  const name = process.argv[2] ?? "claude-read-then-ready";
  const scenario = JSON.parse(await readFile(path.join(PLUGIN_ROOT, "scripts", "scenarios", `${name}.json`), "utf8"));
  const mock = await startMockServer({
    scenario,
    widgetPath: process.env.LAB_WIDGET_PATH ?? path.join(process.cwd(), scenario.widgetFileName),
  });
  process.stdout.write(`${mock.url}\n`);
}
