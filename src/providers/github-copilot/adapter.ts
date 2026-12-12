import type { z } from "zod";

import { createErrorInfo } from "../../errors/index.js";
import type { EventOutcome, ToolKind } from "../../model/events.js";
import { identityClaimSchema, unknownWorkspaceIdentity, type IdentityClaim } from "../../model/identity.js";
import { providerIdSchema, sessionIdSchema, type ProviderId } from "../../model/primitives.js";
import { deriveWorkspaceIdentity } from "../../privacy/workspace.js";
import {
  providerDetectionSchema,
  SILENT_HOOK_RESPONSE,
  unknownDetection,
  type ProviderAdapter,
  type ProviderCapabilities,
  type ProviderContext,
  type ProviderDetection,
  type ProviderDetectionInput,
  type ProviderHookResponse,
  type ProviderIdentityInput,
  type ProviderParseInput,
  type ProviderParseResult,
} from "../adapter.js";
import { createEventFactory } from "../builder.js";
import { GITHUB_COPILOT_DELIVERY_GAPS } from "./delivery.js";
import {
  githubCopilotCommonSchema,
  githubCopilotEventNameSchema,
  githubCopilotPostToolUseFailureSchema,
  githubCopilotPostToolUseSchema,
  githubCopilotPreCompactSchema,
  githubCopilotPreToolUseSchema,
  githubCopilotSessionEndSchema,
  githubCopilotSessionStartSchema,
  githubCopilotUserPromptSchema,
  type GithubCopilotHookEventName,
} from "./payload.js";

export const GITHUB_COPILOT_PROVIDER_ID = "github-copilot" as const;
export const GITHUB_COPILOT_ADAPTER_VERSION = "0.1.0";

/**
 * What the camelCase hooks let this adapter observe.
 *
 * No generation events and no usage: no Copilot hook payload carries a model id
 * or token counts (they reach only Copilot's native OpenTelemetry export). No
 * subagent events: `subagentStart` carries no `agentId` to pair with
 * `subagentStop`. Events fired *inside* a subagent are still stamped with its
 * `agentId`.
 */
export const GITHUB_COPILOT_CAPABILITIES: ProviderCapabilities = Object.freeze({
  lifecycleEvents: Object.freeze([
    "session.start",
    "session.end",
    "prompt.submitted",
    "tool.start",
    "tool.end",
    "compaction.performed",
  ] as const),
  usageTemporality: "delta",
  reportsCachedInput: false,
  reportsCacheCreation: false,
  cacheCreationAccounting: "not-reported",
  reportsReasoningOutput: false,
  reportsProviderTotal: false,
  reportsCost: false,
  emitsSubagentEvents: false,
  emitsCompactionEvents: true,
  // Exit 0 with empty stdout is "no output, default behaviour" for every event;
  // a non-zero preToolUse exit would deny the tool, which the CLI never does.
  requiresHookResponse: false,
  deliveryIdentifier: "none",
});

export type GithubCopilotAdapterOptions = {
  readonly id?: string;
  readonly version?: string;
};

/** The schema each modelled event's payload must satisfy. */
const EVENT_SCHEMAS: Partial<Record<GithubCopilotHookEventName, z.ZodType<Record<string, unknown>>>> = {
  sessionStart: githubCopilotSessionStartSchema,
  sessionEnd: githubCopilotSessionEndSchema,
  userPromptSubmitted: githubCopilotUserPromptSchema,
  userPromptTransformed: githubCopilotUserPromptSchema,
  preToolUse: githubCopilotPreToolUseSchema,
  postToolUse: githubCopilotPostToolUseSchema,
  postToolUseFailure: githubCopilotPostToolUseFailureSchema,
  preCompact: githubCopilotPreCompactSchema,
};

const SESSION_END_REASONS = {
  complete: "completed",
  user_exit: "completed",
  error: "error",
  abort: "aborted",
  timeout: "timeout",
} as const;

/** Copilot runtime tool names (the camelCase format reports these, not Claude's). */
const TOOL_KINDS: Readonly<Record<string, ToolKind>> = Object.freeze({
  bash: "execute",
  powershell: "execute",
  view: "read",
  create: "write",
  edit: "write",
  str_replace_editor: "write",
  apply_patch: "write",
  grep: "search",
  rg: "search",
  glob: "search",
  web_fetch: "network",
  web_search: "network",
  task: "delegate",
  ask_user: "other",
  update_todo: "other",
});

const toolKindOf = (name: string): ToolKind =>
  Object.prototype.hasOwnProperty.call(TOOL_KINDS, name) ? (TOOL_KINDS[name] ?? "unknown") : "unknown";

/** Key-sorted JSON, so the same arguments digest identically on both tool edges. */
const canonicalJson = (value: unknown): string => {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
};

const toolOutcomeOf = (resultType: string | undefined): EventOutcome => {
  switch (resultType) {
    case "success":
      return "ok";
    case "failure":
    case "error":
      return "error";
    case "denied":
    case "rejected":
      return "denied";
    default:
      return "unknown";
  }
};

type Recognized = {
  readonly event: GithubCopilotHookEventName;
  readonly payload: Record<string, unknown> & z.infer<typeof githubCopilotCommonSchema>;
};

/** The payload, validated against the schema of the event the registration named. */
const recognize = (input: ProviderDetectionInput): Recognized | undefined => {
  const event = githubCopilotEventNameSchema.safeParse(input.eventHint);
  if (!event.success) {
    return undefined;
  }
  const schema = EVENT_SCHEMAS[event.data] ?? githubCopilotCommonSchema;
  const parsed = schema.safeParse(input.payload);
  if (!parsed.success) {
    return undefined;
  }
  return { event: event.data, payload: parsed.data as Recognized["payload"] };
};

/**
 * Experimental GitHub Copilot adapter (VS Code agent mode, Copilot CLI, cloud
 * agent). See docs/providers/github-copilot.md for the evidence.
 */
export const createGithubCopilotAdapter = (options: GithubCopilotAdapterOptions = {}): ProviderAdapter => {
  const id: ProviderId = providerIdSchema.parse(options.id ?? GITHUB_COPILOT_PROVIDER_ID);
  const version = options.version ?? GITHUB_COPILOT_ADAPTER_VERSION;

  const detect = (input: ProviderDetectionInput): ProviderDetection => {
    const recognized = recognize(input);
    if (recognized !== undefined) {
      return providerDetectionSchema.parse({
        providerId: id,
        confidence: "exact",
        reasons: [`payload matches the camelCase ${recognized.event} hook named by --event`],
        sourceEventName: recognized.event,
      });
    }
    const event = githubCopilotEventNameSchema.safeParse(input.eventHint);
    if (event.success && githubCopilotCommonSchema.safeParse(input.payload).success) {
      return providerDetectionSchema.parse({
        providerId: id,
        confidence: "weak",
        reasons: [`--event ${event.data} names a github-copilot hook but its event-specific fields are missing`],
        sourceEventName: event.data,
      });
    }
    // Deliberately no shape-only detection: without --event a camelCase payload
    // names no event, and guessing one from which fields are present would make
    // a preToolUse and a postToolUseFailure indistinguishable once a field is
    // optional.
    return unknownDetection([
      event.success
        ? "payload lacks the camelCase sessionId and numeric timestamp every github-copilot hook carries"
        : "github-copilot payloads need --event naming the camelCase hook they were registered for",
    ]);
  };

  const toolCallIdOf = (context: ProviderContext, payload: Recognized["payload"]): string =>
    context.ids.newOpaqueId([
      payload.sessionId,
      "tool",
      String(payload.toolName),
      canonicalJson(payload.toolArgs ?? null),
    ]);

  const identify = (input: ProviderIdentityInput, context: ProviderContext): readonly IdentityClaim[] => {
    const recognized = recognize(input);
    if (recognized === undefined) {
      return [];
    }
    const { event, payload } = recognized;
    const sessionId = sessionIdSchema.parse(payload.sessionId);
    const isTool = event === "preToolUse" || event === "postToolUse" || event === "postToolUseFailure";
    const invocationId = context.ids.newInvocationId({
      providerId: id,
      sessionId,
      sourceEventName: event,
      occurredAt: payload.timestamp,
      ...(isTool ? { discriminator: toolCallIdOf(context, payload) } : {}),
    });
    const workspace =
      payload.cwd === undefined
        ? unknownWorkspaceIdentity()
        : deriveWorkspaceIdentity(context.privacy, { kind: "working-directory", absolutePath: payload.cwd });
    return [
      identityClaimSchema.parse({
        source: `adapter:${id}`,
        confidence: input.detection.confidence,
        fields: { sessionId, invocationId, startedAt: payload.timestamp, workspace },
      }),
    ];
  };

  const parse = (input: ProviderParseInput, context: ProviderContext): ProviderParseResult => {
    const recognized = recognize(input);
    if (recognized === undefined) {
      return {
        status: "failed",
        error: createErrorInfo({
          code: "invalid-input",
          phase: "parsing",
          detail:
            input.eventHint === undefined
              ? "github-copilot payloads need --event naming the camelCase hook they were registered for"
              : "payload does not match the github-copilot camelCase hook named by --event",
        }),
      };
    }
    const { event, payload } = recognized;
    const factory = createEventFactory({
      identity: input.identity,
      sequenceBase: input.sequenceBase,
      context,
      ...(payload.agentId === undefined ? {} : { subagentId: payload.agentId }),
    });

    switch (event) {
      case "sessionStart":
        factory.build({ type: "session.start", sessionKind: "unknown", agentName: "github-copilot" });
        break;
      case "sessionEnd": {
        const end = githubCopilotSessionEndSchema.parse(payload);
        factory.build({
          type: "session.end",
          reason: end.reason === undefined ? "unknown" : SESSION_END_REASONS[end.reason],
        });
        break;
      }
      case "userPromptSubmitted": {
        const prompt = githubCopilotUserPromptSchema.parse(payload);
        factory.build({
          type: "prompt.submitted",
          promptSource: "user",
          content: context.privacy.describeContent({ kind: "prompt", role: "user", text: prompt.prompt }),
        });
        break;
      }
      case "preToolUse": {
        const tool = githubCopilotPreToolUseSchema.parse(payload);
        factory.build({
          type: "tool.start",
          toolCallId: toolCallIdOf(context, payload),
          toolName: tool.toolName,
          toolKind: toolKindOf(tool.toolName),
          ...(tool.toolArgs === undefined
            ? {}
            : {
                input: context.privacy.describeStructured({
                  kind: "tool-input",
                  value: tool.toolArgs,
                  label: tool.toolName,
                }),
              }),
        });
        break;
      }
      case "postToolUse": {
        const tool = githubCopilotPostToolUseSchema.parse(payload);
        const text = tool.toolResult?.textResultForLlm;
        factory.build({
          type: "tool.end",
          toolCallId: toolCallIdOf(context, payload),
          toolName: tool.toolName,
          outcome: toolOutcomeOf(tool.toolResult?.resultType),
          ...(text === undefined
            ? {}
            : {
                output: context.privacy.describeContent({
                  kind: "tool-output",
                  role: "tool",
                  label: tool.toolName,
                  text,
                }),
              }),
        });
        break;
      }
      case "postToolUseFailure": {
        const tool = githubCopilotPostToolUseFailureSchema.parse(payload);
        factory.build({
          type: "tool.end",
          toolCallId: toolCallIdOf(context, payload),
          toolName: tool.toolName,
          outcome: "error",
          ...(tool.error === undefined
            ? {}
            : {
                output: context.privacy.describeContent({
                  kind: "error-message",
                  role: "tool",
                  label: tool.toolName,
                  text: tool.error,
                }),
              }),
        });
        break;
      }
      case "preCompact": {
        const compact = githubCopilotPreCompactSchema.parse(payload);
        factory.build({
          type: "compaction.performed",
          trigger: compact.trigger === "auto" ? "automatic" : compact.trigger === "manual" ? "manual" : "unknown",
        });
        break;
      }
      case "agentStop":
        return {
          status: "ignored",
          reason:
            "agentStop ends a turn but carries no model id, usage, or generation id, so it cannot become a " +
            "generation.end without inventing one",
        };
      case "subagentStart":
      case "subagentStop":
        return {
          status: "ignored",
          reason:
            "subagentStart carries no agentId to pair with subagentStop, so neither edge can form a subagent " +
            "lifecycle; events inside the subagent are stamped with its agentId instead",
        };
      case "errorOccurred":
        return {
          status: "ignored",
          reason: "errorOccurred reports a host error the canonical error.raised (an otel-hook error taxonomy) cannot represent",
        };
      case "userPromptTransformed":
        return {
          status: "ignored",
          reason: "userPromptTransformed restates a prompt userPromptSubmitted already reported",
        };
      case "permissionRequest":
      case "notification":
        return { status: "ignored", reason: `${event} is a CLI interaction notice, not a lifecycle fact` };
    }

    return { status: "parsed", events: factory.events(), targetHints: factory.targetHints() };
  };

  const hookResponse = (): ProviderHookResponse => SILENT_HOOK_RESPONSE;

  return {
    id,
    version,
    capabilities: GITHUB_COPILOT_CAPABILITIES,
    detect,
    identify,
    deliveryGaps: GITHUB_COPILOT_DELIVERY_GAPS,
    parse,
    hookResponse,
  };
};
