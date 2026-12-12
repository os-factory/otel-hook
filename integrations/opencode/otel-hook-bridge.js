// otel-hook bridge for OpenCode — forwards OpenCode activity to `otel-hook`.
//
// OpenCode has no command hooks; its extension point is an in-process plugin,
// with two incompatible plugin APIs (V1 1.x and V2 2.x). This one file serves
// both: its default export carries a V1 `server()` and a V2 `setup()`, which
// OpenCode supports from 1.18.29. Each observed fact becomes one
// `otel-hook/opencode` v1 envelope (see src/providers/opencode/payload.ts),
// written to the stdin of `otel-hook run --provider opencode`.
//
// Install: copy this file to `.opencode/plugins/otel-hook-bridge.js` (project)
// or `~/.config/opencode/plugins/otel-hook-bridge.js` (global). Configure with:
//   OTEL_HOOK_OPENCODE_COMMAND  command to run, default "otel-hook run --provider opencode"
//                               (append exporter flags here, e.g. "--endpoint http://127.0.0.1:4318")
//   OTEL_HOOK_OPENCODE_DISABLED set to "1" to turn the bridge off
// or, under V2, the plugin options `{ "command": "..." }`.
//
// Telemetry must never slow or break the agent: every send is fire-and-forget,
// every failure is swallowed, and nothing here awaits the hook process.
import { spawn } from "node:child_process";

export const BRIDGE_ID = "otel-hook/opencode";
export const BRIDGE_VERSION = 1;
const DEFAULT_COMMAND = "otel-hook run --provider opencode";

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value) => (typeof value === "string" && value.length > 0 ? value : undefined);
const num = (value) => (typeof value === "number" && Number.isFinite(value) ? value : undefined);
const prune = (value) => Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));

/** OpenCode `TokenUsage.Info` / `AssistantMessage.tokens`, minus V1's raw `total`. */
const tokensOf = (tokens) => {
  if (!isObject(tokens) || !isObject(tokens.cache)) {
    return undefined;
  }
  const values = [tokens.input, tokens.output, tokens.reasoning, tokens.cache.read, tokens.cache.write];
  if (!values.every((value) => Number.isInteger(value) && value >= 0)) {
    return undefined;
  }
  return {
    input: tokens.input,
    output: tokens.output,
    reasoning: tokens.reasoning,
    cache: { read: tokens.cache.read, write: tokens.cache.write },
  };
};

/** Text from V1 message parts or a V2 prompt, best-effort: only `text` parts. */
const textOf = (value) => {
  if (typeof value === "string") {
    return value;
  }
  const parts = Array.isArray(value) ? value : isObject(value) && Array.isArray(value.parts) ? value.parts : undefined;
  if (parts === undefined) {
    return isObject(value) ? str(value.text) : undefined;
  }
  const texts = parts.filter((part) => isObject(part) && part.type === "text" && typeof part.text === "string");
  return texts.length === 0 ? undefined : texts.map((part) => part.text).join("\n");
};

/** V2 `Tool.Result`: structured output when present, else its text content. */
const toolOutputOf = (result) => {
  if (!isObject(result)) {
    return undefined;
  }
  if (result.output !== undefined) {
    return result.output;
  }
  return textOf(Array.isArray(result.content) ? result.content : result.content === undefined ? undefined : [{ type: "text", text: result.content }]);
};

/**
 * Turns OpenCode facts into envelopes. Pure apart from `send` and `now`, which
 * the tests inject; holds only the per-process bookkeeping a plugin legitimately
 * owns (which session runs which version, which messages were already sent).
 */
export const createEnvelopeBuilder = ({ line, directory, version, send, now = Date.now }) => {
  const sessionVersions = new Map();
  const sentMessages = new Set();
  const stepModels = new Map();

  const emit = (event, sessionID, fields, occurredAt) => {
    if (str(sessionID) === undefined) {
      return;
    }
    const known = version ?? sessionVersions.get(sessionID);
    const envelope = prune({
      bridge: BRIDGE_ID,
      bridgeVersion: BRIDGE_VERSION,
      event,
      sessionID,
      occurredAt: Math.max(0, Math.trunc(num(occurredAt) ?? now())),
      directory: str(directory),
      opencode: prune({ line, version: str(known) }),
      ...prune(fields),
    });
    try {
      send(envelope);
    } catch {
      // Fire-and-forget: telemetry never fails the agent.
    }
  };

  const modelOf = (id, providerID) => (str(id) === undefined ? undefined : prune({ id, providerID: str(providerID) }));

  return {
    sessionCreated({ sessionID, parentID, agent, model, version: sessionVersion, occurredAt }) {
      if (str(sessionVersion) !== undefined) {
        sessionVersions.set(sessionID, sessionVersion);
      }
      emit("session.created", sessionID, { parentID: str(parentID), agent: str(agent), model }, occurredAt);
    },
    promptSubmitted({ sessionID, messageID, text }) {
      emit("prompt.submitted", sessionID, { messageID: str(messageID), text: typeof text === "string" ? text : undefined });
    },
    toolStarted({ sessionID, callID, tool, input }) {
      if (str(callID) === undefined || str(tool) === undefined) {
        return;
      }
      emit("tool.started", sessionID, { callID, tool, input });
    },
    toolEnded({ sessionID, callID, tool, status, output, error, occurredAt }) {
      if (str(callID) === undefined || str(tool) === undefined) {
        return;
      }
      emit(
        "tool.ended",
        sessionID,
        { callID, tool, status, output: status === "completed" ? output : undefined, error: status === "error" ? str(error) : undefined },
        occurredAt,
      );
    },
    stepStarted({ messageID, model }) {
      if (str(messageID) !== undefined && model !== undefined) {
        stepModels.set(messageID, model);
      }
    },
    generationEnded({ sessionID, messageID, model, finish, errorType, cost, tokens, occurredAt }) {
      if (str(messageID) === undefined || sentMessages.has(messageID)) {
        return;
      }
      sentMessages.add(messageID);
      const resolvedModel = model ?? stepModels.get(messageID);
      stepModels.delete(messageID);
      emit(
        "generation.ended",
        sessionID,
        { messageID, model: resolvedModel, finish: str(finish), errorType: str(errorType), cost: num(cost), tokens: tokensOf(tokens) },
        occurredAt,
      );
    },
    compactionEnded({ sessionID, reason, occurredAt }) {
      emit("compaction.ended", sessionID, { reason: reason === "auto" || reason === "manual" ? reason : "unknown" }, occurredAt);
    },
    modelOf,
  };
};

/** Default transport: one short-lived `otel-hook run` per envelope, stdin only. */
export const createCommandSender = (command) => {
  const argv = command.trim().split(/\s+/).filter(Boolean);
  return (envelope) => {
    try {
      const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
      child.on("error", () => {});
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(envelope));
      child.unref();
    } catch {
      // A missing binary must not surface in the agent.
    }
  };
};

const disabled = () => process.env.OTEL_HOOK_OPENCODE_DISABLED === "1";
const commandFrom = (options) =>
  str(isObject(options) ? options.command : undefined) ?? str(process.env.OTEL_HOOK_OPENCODE_COMMAND) ?? DEFAULT_COMMAND;

// ---------------------------------------------------------------------------
// OpenCode V1 (1.x): `server(input) => Hooks`. Shapes from v1.19.6
// packages/plugin/src/index.ts and packages/schema/src/v1/session.ts.
// ---------------------------------------------------------------------------
export const createV1Hooks = (input, { send, now } = {}) => {
  const bridge = createEnvelopeBuilder({
    line: "v1",
    directory: isObject(input) ? input.directory : undefined,
    send: send ?? createCommandSender(commandFrom(undefined)),
    now,
  });
  return {
    event: async ({ event } = {}) => {
      if (!isObject(event) || !isObject(event.properties)) {
        return;
      }
      const props = event.properties;
      switch (event.type) {
        case "session.created": {
          const info = isObject(props.info) ? props.info : {};
          bridge.sessionCreated({
            sessionID: props.sessionID ?? info.id,
            parentID: info.parentID,
            agent: info.agent,
            model: isObject(info.model) ? bridge.modelOf(info.model.id, info.model.providerID) : undefined,
            version: info.version,
            occurredAt: isObject(info.time) ? info.time.created : undefined,
          });
          return;
        }
        case "message.updated": {
          // Fires several times per assistant message (created, each step,
          // completed); only the completed message is a finished generation.
          const info = props.info;
          if (!isObject(info) || info.role !== "assistant" || !isObject(info.time) || num(info.time.completed) === undefined) {
            return;
          }
          bridge.generationEnded({
            sessionID: info.sessionID,
            messageID: info.id,
            model: bridge.modelOf(info.modelID, info.providerID),
            finish: info.finish,
            errorType: isObject(info.error) ? str(info.error.name) ?? "error" : undefined,
            cost: info.cost,
            tokens: info.tokens,
            occurredAt: info.time.completed,
          });
          return;
        }
        case "message.part.updated": {
          // V1 `tool.execute.after` fires on success only; a failed call is
          // visible only as a tool part reaching `error`.
          const part = props.part;
          if (!isObject(part) || part.type !== "tool" || !isObject(part.state) || part.state.status !== "error") {
            return;
          }
          bridge.toolEnded({
            sessionID: part.sessionID,
            callID: part.callID,
            tool: part.tool,
            status: "error",
            error: part.state.error,
            occurredAt: isObject(part.state.time) ? part.state.time.end : undefined,
          });
          return;
        }
        case "session.compacted":
          bridge.compactionEnded({ sessionID: props.sessionID, reason: "unknown" });
          return;
        default:
      }
    },
    "chat.message": async (hookInput, output) => {
      bridge.promptSubmitted({
        sessionID: hookInput?.sessionID,
        messageID: hookInput?.messageID ?? (isObject(output?.message) ? output.message.id : undefined),
        text: textOf(output?.parts),
      });
    },
    "tool.execute.before": async (hookInput, output) => {
      bridge.toolStarted({ sessionID: hookInput?.sessionID, callID: hookInput?.callID, tool: hookInput?.tool, input: output?.args });
    },
    "tool.execute.after": async (hookInput, output) => {
      bridge.toolEnded({
        sessionID: hookInput?.sessionID,
        callID: hookInput?.callID,
        tool: hookInput?.tool,
        status: "completed",
        output: output?.output,
      });
    },
  };
};

// ---------------------------------------------------------------------------
// OpenCode V2 (2.x): `setup(ctx)`. Shapes from v2.5.1 packages/plugin/src/
// promise/{tool,session,event}.ts and packages/schema/src/session-event.ts.
// ---------------------------------------------------------------------------
const V2_EVENT_TYPES = [
  "session.created",
  "session.step.started",
  "session.step.ended",
  "session.step.failed",
  "session.compaction.ended",
];

export const setupV2 = async (ctx, { send, now } = {}) => {
  const bridge = createEnvelopeBuilder({
    line: "v2",
    directory: ctx?.location?.directory,
    version: str(ctx?.app?.version),
    send: send ?? createCommandSender(commandFrom(ctx?.options)),
    now,
  });

  await ctx?.tool?.hook?.("execute.before", (event) => {
    bridge.toolStarted({ sessionID: event?.sessionID, callID: event?.id, tool: event?.tool, input: event?.input });
  });
  await ctx?.tool?.hook?.("execute.after", (event) => {
    bridge.toolEnded({
      sessionID: event?.sessionID,
      callID: event?.id,
      tool: event?.tool,
      status: event?.status === "completed" ? "completed" : "error",
      output: toolOutputOf(event?.result),
      error: isObject(event?.error) ? event.error.message : undefined,
    });
  });
  await ctx?.session?.hook?.("prompt", (event) => {
    bridge.promptSubmitted({ sessionID: event?.sessionID, messageID: event?.messageID, text: textOf(event?.prompt) });
  });

  const controller = new AbortController();
  const pump = async () => {
    const stream = ctx?.event?.subscribe?.({ signal: controller.signal, types: V2_EVENT_TYPES });
    if (stream === undefined) {
      return;
    }
    for await (const event of stream) {
      const data = isObject(event?.data) ? event.data : {};
      const occurredAt = num(event?.created);
      switch (event?.type) {
        case "session.created":
          bridge.sessionCreated({
            sessionID: data.sessionID,
            parentID: data.parentID,
            agent: data.agent,
            model: isObject(data.model) ? bridge.modelOf(data.model.id, data.model.providerID) : undefined,
            version: data.version,
            occurredAt,
          });
          break;
        case "session.step.started":
          bridge.stepStarted({
            messageID: data.assistantMessageID,
            model: isObject(data.model) ? bridge.modelOf(data.model.id, data.model.providerID) : undefined,
          });
          break;
        case "session.step.ended":
        case "session.step.failed":
          bridge.generationEnded({
            sessionID: data.sessionID,
            messageID: data.assistantMessageID,
            finish: data.finish,
            errorType: event.type === "session.step.failed" ? (isObject(data.error) ? str(data.error.type) ?? "error" : "error") : undefined,
            cost: data.cost,
            tokens: data.tokens,
            occurredAt,
          });
          break;
        case "session.compaction.ended":
          bridge.compactionEnded({ sessionID: data.sessionID, reason: data.reason, occurredAt });
          break;
        default:
      }
    }
  };
  pump().catch(() => {});
  return () => controller.abort();
};

export default {
  id: "otel-hook-bridge",
  // OpenCode V1 plugin entry.
  server: async (input) => (disabled() ? {} : createV1Hooks(input)),
  // OpenCode V2 plugin entry.
  setup: async (ctx) => (disabled() ? undefined : setupV2(ctx)),
};
