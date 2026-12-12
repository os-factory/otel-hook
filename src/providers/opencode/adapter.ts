import { createErrorInfo } from "../../errors/index.js";
import type { ModelDescriptor } from "../../model/events.js";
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
import { OPENCODE_DELIVERY_GAPS, opencodeDeliveryIdentity } from "./delivery.js";
import {
  OPENCODE_BRIDGE_ID,
  opencodeHookPayloadSchema,
  opencodeWeakShapeSchema,
  type OpencodeHookPayload,
} from "./payload.js";
import { inferOpencodeToolKind } from "./tool-kind.js";
import { normalizeOpencodeUsage } from "./usage.js";

export const OPENCODE_PROVIDER_ID = "opencode" as const;
export const OPENCODE_ADAPTER_VERSION = "0.1.0";

/**
 * What the bridge envelope lets this adapter observe.
 *
 * Usage is per model request (`delta`), with OpenCode's disjoint cache and
 * reasoning buckets folded back into inclusive totals (see `./usage.ts`), and
 * cost is OpenCode's own USD figure. No `generation.start`: the bridge forwards
 * a generation once, when it ends, because that is the one callback carrying the
 * model, finish reason, usage, and cost together. No `session.end`: neither
 * plugin API exposes a session ending (deletion is not an end, and idle is a turn
 * boundary).
 */
export const OPENCODE_CAPABILITIES: ProviderCapabilities = Object.freeze({
  lifecycleEvents: Object.freeze([
    "session.start",
    "prompt.submitted",
    "generation.end",
    "tool.start",
    "tool.end",
    "compaction.performed",
  ] as const),
  usageTemporality: "delta",
  reportsCachedInput: true,
  reportsCacheCreation: true,
  cacheCreationAccounting: "included-in-input",
  reportsReasoningOutput: true,
  reportsProviderTotal: false,
  reportsCost: true,
  emitsSubagentEvents: false,
  emitsCompactionEvents: true,
  // The bridge launches the hook fire-and-forget and never reads its stdout.
  requiresHookResponse: false,
  deliveryIdentifier: "partial",
});

export type OpencodeAdapterOptions = {
  readonly id?: string;
  readonly version?: string;
};

const UNKNOWN_MODEL: ModelDescriptor = Object.freeze({ modelId: "unknown" });

/** The OpenCode finish reasons that mean the request completed normally. */
const OK_FINISH_REASONS = new Set(["stop", "length", "tool-calls", "end_turn", "max_tokens", "tool_use"]);

const discriminatorOf = (payload: OpencodeHookPayload): string | undefined => {
  switch (payload.event) {
    case "tool.started":
    case "tool.ended":
      return payload.callID;
    case "generation.ended":
      return payload.messageID;
    case "prompt.submitted":
      return payload.messageID;
    case "session.created":
    case "compaction.ended":
      return undefined;
  }
};

/**
 * Experimental OpenCode adapter over the bridge envelope (`./payload.ts`).
 * See docs/providers/opencode.md for the evidence behind every mapping.
 */
export const createOpencodeAdapter = (options: OpencodeAdapterOptions = {}): ProviderAdapter => {
  const id: ProviderId = providerIdSchema.parse(options.id ?? OPENCODE_PROVIDER_ID);
  const version = options.version ?? OPENCODE_ADAPTER_VERSION;

  const detect = (input: ProviderDetectionInput): ProviderDetection => {
    const full = opencodeHookPayloadSchema.safeParse(input.payload);
    if (full.success) {
      return providerDetectionSchema.parse({
        providerId: id,
        confidence: "exact",
        reasons: [`payload is a ${OPENCODE_BRIDGE_ID} v1 ${full.data.event} envelope`],
        sourceEventName: full.data.event,
        ...(full.data.opencode?.version === undefined ? {} : { providerVersion: full.data.opencode.version }),
      });
    }
    const weak = opencodeWeakShapeSchema.safeParse(input.payload);
    if (weak.success) {
      return providerDetectionSchema.parse({
        providerId: id,
        confidence: "weak",
        reasons: [`payload names the ${OPENCODE_BRIDGE_ID} bridge but its fields do not match bridge version 1`],
        sourceEventName: weak.data.event,
      });
    }
    return unknownDetection([`payload is not a ${OPENCODE_BRIDGE_ID} envelope`]);
  };

  const identify = (input: ProviderIdentityInput, context: ProviderContext): readonly IdentityClaim[] => {
    const parsed = opencodeHookPayloadSchema.safeParse(input.payload);
    if (!parsed.success) {
      return [];
    }
    const payload = parsed.data;
    const sessionId = sessionIdSchema.parse(payload.sessionID);
    const discriminator = discriminatorOf(payload);
    const invocationId = context.ids.newInvocationId({
      providerId: id,
      sessionId,
      sourceEventName: payload.event,
      occurredAt: payload.occurredAt,
      ...(discriminator === undefined ? {} : { discriminator }),
    });
    const workspace =
      payload.directory === undefined
        ? unknownWorkspaceIdentity()
        : deriveWorkspaceIdentity(context.privacy, { kind: "working-directory", absolutePath: payload.directory });
    return [
      identityClaimSchema.parse({
        source: `adapter:${id}`,
        confidence: input.detection.confidence,
        fields: { sessionId, invocationId, startedAt: payload.occurredAt, workspace },
      }),
    ];
  };

  const parse = (input: ProviderParseInput, context: ProviderContext): ProviderParseResult => {
    const parsed = opencodeHookPayloadSchema.safeParse(input.payload);
    if (!parsed.success) {
      return {
        status: "failed",
        error: createErrorInfo({
          code: "invalid-input",
          phase: "parsing",
          detail: `payload does not match the ${OPENCODE_BRIDGE_ID} v1 envelope`,
        }),
      };
    }
    const payload = parsed.data;
    const factory = createEventFactory({ identity: input.identity, sequenceBase: input.sequenceBase, context });
    const warnings: string[] = [];
    const toolCallId = (callID: string): string => context.ids.newOpaqueId([payload.sessionID, "call", callID]);

    switch (payload.event) {
      case "session.created":
        factory.build({
          type: "session.start",
          sessionKind: "unknown",
          agentName: "opencode",
          ...(payload.opencode?.version === undefined ? {} : { agentVersion: payload.opencode.version }),
          ...(payload.model === undefined
            ? {}
            : {
                model: {
                  modelId: payload.model.id,
                  ...(payload.model.providerID === undefined ? {} : { vendor: payload.model.providerID }),
                },
              }),
        });
        break;
      case "prompt.submitted":
        factory.build({
          type: "prompt.submitted",
          promptSource: "user",
          ...(payload.text === undefined
            ? {}
            : { content: context.privacy.describeContent({ kind: "prompt", role: "user", text: payload.text }) }),
        });
        break;
      case "tool.started":
        factory.build({
          type: "tool.start",
          toolCallId: toolCallId(payload.callID),
          toolName: payload.tool,
          toolKind: inferOpencodeToolKind(payload.tool),
          ...(payload.input === undefined
            ? {}
            : {
                input: context.privacy.describeStructured({
                  kind: "tool-input",
                  value: payload.input,
                  label: payload.tool,
                }),
              }),
        });
        break;
      case "tool.ended":
        factory.build({
          type: "tool.end",
          toolCallId: toolCallId(payload.callID),
          toolName: payload.tool,
          outcome: payload.status === "completed" ? "ok" : "error",
          ...(payload.status === "completed" && payload.output !== undefined
            ? {
                output: context.privacy.describeStructured({
                  kind: "tool-output",
                  value: payload.output,
                  label: payload.tool,
                }),
              }
            : {}),
          ...(payload.status === "error" && payload.error !== undefined
            ? { output: context.privacy.describeContent({ kind: "error-message", role: "tool", label: payload.tool, text: payload.error }) }
            : {}),
        });
        break;
      case "generation.ended": {
        const model: ModelDescriptor =
          payload.model === undefined
            ? (input.sessionModel ?? UNKNOWN_MODEL)
            : {
                modelId: payload.model.id,
                ...(payload.model.providerID === undefined ? {} : { vendor: payload.model.providerID }),
              };
        const usage = payload.tokens === undefined ? undefined : normalizeOpencodeUsage(payload.tokens);
        warnings.push(...(usage?.warnings ?? []));
        const outcome =
          payload.errorType !== undefined
            ? "error"
            : payload.finish === undefined
              ? "unknown"
              : OK_FINISH_REASONS.has(payload.finish)
                ? "ok"
                : payload.finish === "error"
                  ? "error"
                  : "unknown";
        factory.build({
          type: "generation.end",
          generationId: context.ids.newOpaqueId([payload.sessionID, "message", payload.messageID]),
          model,
          outcome,
          ...(payload.finish === undefined ? {} : { stopReason: payload.finish }),
          ...(usage?.usage === undefined ? {} : { usage: usage.usage }),
          ...(payload.cost === undefined
            ? {}
            : { cost: { currency: "USD", amount: payload.cost, source: "provider-reported" as const } }),
        });
        break;
      }
      case "compaction.ended":
        factory.build({
          type: "compaction.performed",
          trigger: payload.reason === "auto" ? "automatic" : payload.reason === "manual" ? "manual" : "unknown",
        });
        break;
    }

    return {
      status: "parsed",
      events: factory.events(),
      ...(warnings.length === 0 ? {} : { warnings }),
      targetHints: factory.targetHints(),
    };
  };

  const hookResponse = (): ProviderHookResponse => SILENT_HOOK_RESPONSE;

  return {
    id,
    version,
    capabilities: OPENCODE_CAPABILITIES,
    detect,
    identify,
    deliveryIdentity: opencodeDeliveryIdentity,
    deliveryGaps: OPENCODE_DELIVERY_GAPS,
    parse,
    hookResponse,
  };
};
