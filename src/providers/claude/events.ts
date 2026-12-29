import { createErrorInfo } from "../../errors/index.js";
import { SESSION_START_SOURCES, type ModelDescriptor, type SessionStartSource } from "../../model/index.js";
import { createEventFactory } from "../builder.js";
import type { ProviderContext, ProviderParseInput, ProviderParseResult } from "../adapter.js";
import { subagentInvocationIdFor } from "./identity.js";
import { normalizeClaudeHookPayload } from "./payload-normalize.js";
import { coalesceUsageRequests } from "./requests.js";
import { claudeHookPayloadSchema, type ClaudeUsage, type ClaudeUsageRequest } from "./schema.js";
import { extractClaudeAssistantText } from "./stop-content.js";
import { sessionCwdHint } from "../../model/target.js";
import { claudeTargetHint } from "./target.js";
import { inferToolKind } from "./tool-kind.js";
import { cacheCreation1hOf, extractClaudeUsage, normalizeClaudeUsage } from "./usage.js";

/**
 * Claude Code hooks never report a model identifier on the events this
 * adapter turns into `generation.start`/`generation.end` (`Stop`,
 * `StopFailure`). Only `SessionStart` names one.
 *
 * So a generation's model comes from, in order:
 *
 * 1. a `model` a wrapping harness attached to the stop payload — the per-turn
 *    model it read from the transcript's last assistant message, the only
 *    source that follows a `/model` switch exactly;
 * 2. the session's model, which the core remembers from `SessionStart` (or the
 *    last turn that named one) and hands in as `sessionModel` (ADR 0006: the
 *    adapter itself holds no cross-invocation state);
 * 3. `unknown`, when nothing in this session ever named a model. Using a
 *    real-looking model id here would assert something no payload said;
 *    `unknown` is the same honest-absence sentinel the core model uses for
 *    provider and workspace identity.
 *
 * The request model (`generation.start`) prefers the session's model, since that
 * is what the turn was sent to; the response model (`generation.end`) prefers the
 * attached per-turn one, since that is what answered.
 */
const UNKNOWN_MODEL: ModelDescriptor = { modelId: "unknown" };

const generationModels = (
  attached: string | undefined,
  sessionModel: ModelDescriptor | undefined,
): { readonly request: ModelDescriptor; readonly response: ModelDescriptor } => {
  const turnModel: ModelDescriptor | undefined = attached === undefined ? undefined : { modelId: attached };
  return {
    request: sessionModel ?? turnModel ?? UNKNOWN_MODEL,
    response: turnModel ?? sessionModel ?? UNKNOWN_MODEL,
  };
};

type SessionEndReason = "completed" | "aborted" | "error" | "timeout" | "unknown";

const SESSION_END_REASON: Readonly<Record<string, SessionEndReason>> = Object.freeze({
  completed: "completed",
  aborted: "aborted",
  error: "error",
  timeout: "timeout",
  clear: "completed",
  resume: "completed",
  prompt_input_exit: "completed",
  logout: "aborted",
  bypass_permissions_disabled: "aborted",
  other: "unknown",
});

const mapSessionEndReason = (raw: string | undefined): SessionEndReason =>
  raw === undefined ? "unknown" : (SESSION_END_REASON[raw] ?? "unknown");

/** `SessionStart.source` values Claude Code documents; anything else is not exported. */
const startSourceOf = (raw: string | undefined): { readonly startSource?: SessionStartSource } => {
  const known = SESSION_START_SOURCES.find((source) => source === raw);
  return known === undefined ? {} : { startSource: known };
};

type CompactionTrigger = "automatic" | "manual" | "unknown";

const mapCompactTrigger = (raw: string | undefined): CompactionTrigger => {
  if (raw === "auto" || raw === "automatic") {
    return "automatic";
  }
  if (raw === "manual") {
    return "manual";
  }
  return "unknown";
};

type GenerationOutcome = "ok" | "error" | "cancelled" | "timeout" | "denied" | "unknown";

/** `StopFailure` error categories that represent the request being refused rather than failing. */
const DENIED_STOP_FAILURE_TYPES: ReadonlySet<string> = new Set([
  "authentication_failed",
  "oauth_org_not_allowed",
  "billing_error",
]);

const mapStopFailureOutcome = (errorType: string): GenerationOutcome =>
  DENIED_STOP_FAILURE_TYPES.has(errorType) ? "denied" : "error";

/**
 * Most per-request generations one stop reports (issue #82). A longer turn's
 * consecutive requests are merged into this many generations, so a stop stays
 * bounded in events, spans and state writes while keeping every token.
 */
export const MAX_CLAUDE_REQUEST_GENERATIONS = 128;
/** Events a stop builds besides its per-request generations: its own generation's two edges and a subagent end. */
const STOP_EVENT_RESERVE = 4;

/** A request placed in time, ready to become a generation. */
type PlannedRequest = {
  readonly request: ClaudeUsageRequest;
  readonly startedAt: number;
  readonly endedAt: number;
};

type RequestPlan = { readonly requests: readonly PlannedRequest[]; readonly earliestStart: number };

/**
 * Where a turn's generation starts: at its prompt when the core recorded one
 * (issue #80), else at its first request when the transcript said when that was
 * sent (issue #82) — a hook-continued stop, or a session the hook joined late —
 * else at the stop.
 */
const startOfTurn = (
  fromPrompt: { readonly occurredAt?: number },
  plan: RequestPlan | undefined,
): { readonly occurredAt?: number } =>
  fromPrompt.occurredAt !== undefined || plan === undefined ? fromPrompt : { occurredAt: plan.earliestStart };

const applyUsage = (normalized: ReturnType<typeof normalizeClaudeUsage>): { usage?: ReturnType<typeof normalizeClaudeUsage>["usage"] } =>
  normalized.usage === undefined ? {} : { usage: normalized.usage };

export const parseClaudeCode = (
  input: ProviderParseInput,
  context: ProviderContext,
): ProviderParseResult => {
  const normalizedPayload = normalizeClaudeHookPayload(input.payload);
  const parsed = claudeHookPayloadSchema.safeParse(normalizedPayload);
  if (!parsed.success) {
    const rawEventName =
      typeof input.payload === "object" && input.payload !== null
        ? (input.payload as Record<string, unknown>).hook_event_name
        : undefined;
    return {
      status: "failed",
      error: createErrorInfo({
        code: "invalid-input",
        phase: "parsing",
        detail: `payload failed Claude Code schema validation: ${parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "<root>"} ${issue.message}`)
          .join("; ")}`.slice(0, 480),
        details: { "hook.event_name": typeof rawEventName === "string" ? rawEventName : "" },
      }),
    };
  }
  const payload = parsed.data;
  const extractedUsage = extractClaudeUsage(normalizedPayload);

  const factory = createEventFactory({
    identity: input.identity,
    sequenceBase: input.sequenceBase,
    context,
    // Present exactly when the hook fired inside a subagent (or describes one,
    // on SubagentStart/SubagentStop).
    ...(payload.agent_id === undefined ? {} : { subagentId: payload.agent_id }),
  });
  const warnings: string[] = [];
  const targetHintFor = (toolName: string, toolInput: unknown) => {
    const hint = claudeTargetHint(toolName, toolInput, payload.cwd);
    return hint === undefined ? {} : { targetHint: hint };
  };
  // The session's own directory: where it runs before any tool names a path.
  const sessionHint = sessionCwdHint(payload.cwd);
  const sessionTarget = sessionHint === undefined ? {} : { targetHint: sessionHint };
  /**
   * Which prompt and which subagent every generation of this callback belongs
   * to: Claude Code's `prompt_id`, and `agent_type` inside a subagent.
   */
  const generationOwner = {
    ...(payload.prompt_id === undefined || payload.prompt_id.length > 256 ? {} : { promptId: payload.prompt_id }),
    ...(payload.agent_id === undefined || payload.agent_type === undefined || payload.agent_type.length > 256
      ? {}
      : { subagentType: payload.agent_type }),
  };

  const withUsage = (usage: ClaudeUsage | undefined) => {
    const normalized = normalizeClaudeUsage(usage);
    warnings.push(...normalized.warnings);
    return applyUsage(normalized);
  };

  /** Usage plus the attacher's statement of whether it covers the whole turn. */
  const withPartialUsage = (usage: ClaudeUsage | undefined, partial: boolean | undefined) => {
    const applied = withUsage(usage);
    if (usage === undefined || applied.usage === undefined) {
      return applied;
    }
    const hourly = cacheCreation1hOf(usage, applied.usage.cacheCreationInputTokens);
    return {
      ...applied,
      ...(partial === undefined ? {} : { usagePartial: partial }),
      ...(hourly === undefined ? {} : { cacheCreation1hInputTokens: hourly }),
    };
  };

  /**
   * Where a turn's generation starts (issue #80). Claude Code reports no start
   * edge: `Stop` / `StopFailure` fire once the turn is over, and a generation
   * built from that callback alone would open a millisecond before it closes.
   * The turn began at its prompt, which the core remembers and hands in, so the
   * generation starts there. Not for a hook-continued stop (`stop_hook_active`):
   * that continuation began when the previous stop was blocked, not at the
   * prompt, and starting it there would overlap the generation it continues.
   * Not when the recorded start is in the future either — a clock skew between
   * hook processes must not make a span end before it starts.
   */
  const turnStartFor = (stopHookActive: boolean | undefined): { readonly occurredAt?: number } =>
    input.turnStartMillis !== undefined &&
    stopHookActive !== true &&
    input.turnStartMillis <= context.clock.now()
      ? { occurredAt: input.turnStartMillis }
      : {};

  /**
   * Place the requests a stop carries (`usage_requests`, read from the
   * transcript) in time, bounded by {@link MAX_CLAUDE_REQUEST_GENERATIONS} and by
   * the room the invocation's event limit leaves. `undefined` when there are
   * none: the stop then reports `usage` on its own generation, as before.
   *
   * A time the transcript did not give, or one in the future (a clock skew
   * between Claude Code and this process), is the time of the stop: a span must
   * not end after it was exported, nor start after it ended.
   */
  const planRequests = (requests: readonly ClaudeUsageRequest[] | undefined): RequestPlan | undefined => {
    if (requests === undefined || requests.length === 0) {
      return undefined;
    }
    const now = context.clock.now();
    const room = Math.floor((context.limits.maxEventsPerInvocation - STOP_EVENT_RESERVE) / 2);
    const planned = coalesceUsageRequests(requests, Math.min(MAX_CLAUDE_REQUEST_GENERATIONS, room)).map(
      (request): PlannedRequest => {
        const endedAt = Math.min(request.ended_at ?? now, now);
        return { request, endedAt, startedAt: Math.min(request.started_at ?? endedAt, endedAt) };
      },
    );
    return { requests: planned, earliestStart: Math.min(...planned.map((request) => request.startedAt)) };
  };

  /**
   * One generation per model request (issue #82): its own model, usage and
   * timing, so a receiver that books usage by time places each request where it
   * ran rather than at the stop that reported it.
   *
   * The generation id is derived from the request's own id (`message.id`), so
   * a request reported again — a record of it that straddled a stop — keeps its
   * identity and a receiver keyed on `otelhook.generation.id` holds it once.
   * The duration is stated, because the start edge is built in the same batch
   * as the end and a metric must not measure it from the turn's prompt.
   */
  const buildRequestGenerations = (plan: RequestPlan, fallbackModel: ModelDescriptor): void => {
    for (const { request, startedAt, endedAt } of plan.requests) {
      const generationId = context.ids.newOpaqueId([
        "claude-request",
        payload.session_id,
        request.id ?? `anonymous:${String(startedAt)}:${String(endedAt)}:${String(request.usage.output_tokens)}`,
      ]);
      const model = request.model === undefined ? fallbackModel : { modelId: request.model };
      // The request's own tool calls, for the core to resolve (ADR 0008, Wave 2).
      const requestTools = (request.tool_targets ?? []).map((tool) => ({
        write: tool.write,
        hint: {
          source: "tool-path" as const,
          paths: [tool.path],
          ...(tool.cwd === undefined ? {} : { baseDirectory: tool.cwd }),
        },
      }));
      const withTools = requestTools.length === 0 ? {} : { requestTools };
      factory.build({
        type: "generation.start",
        ...generationOwner,
        ...withTools,
        generationId,
        model,
        occurredAt: startedAt,
      });
      factory.build({
        type: "generation.end",
        ...generationOwner,
        ...withTools,
        generationId,
        model,
        outcome: "ok",
        durationMillis: endedAt - startedAt,
        occurredAt: endedAt,
        ...withPartialUsage(request.usage, false),
      });
    }
  };

  switch (payload.hook_event_name) {
    case "SessionStart":
      factory.build({
        type: "session.start",
        sessionKind: "unknown",
        ...startSourceOf(payload.source),
        agentName: "claude-code",
        ...(payload.model === undefined ? {} : { model: { modelId: payload.model } }),
        ...sessionTarget,
      });
      break;

    case "SessionEnd":
      factory.build({
        type: "session.end",
        reason: mapSessionEndReason(payload.reason ?? payload.end_reason),
        ...withUsage(extractedUsage),
      });
      break;

    case "UserPromptSubmit":
      factory.build({
        type: "prompt.submitted",
        promptSource: "user",
        ...(generationOwner.promptId === undefined ? {} : { promptId: generationOwner.promptId }),
        content: context.privacy.describeContent({ kind: "prompt", role: "user", text: payload.prompt }),
        ...sessionTarget,
      });
      break;

    case "PreToolUse":
      factory.build({
        type: "tool.start",
        toolCallId: payload.tool_use_id,
        toolName: payload.tool_name,
        toolKind: inferToolKind(payload.tool_name),
        ...targetHintFor(payload.tool_name, payload.tool_input),
        ...(payload.tool_input === undefined
          ? {}
          : {
              input: context.privacy.describeStructured({
                kind: "tool-input",
                value: payload.tool_input,
                label: payload.tool_name,
              }),
            }),
      });
      break;

    case "PostToolUse":
      factory.build({
        type: "tool.end",
        toolCallId: payload.tool_use_id,
        toolName: payload.tool_name,
        outcome: "ok",
        ...targetHintFor(payload.tool_name, payload.tool_input),
        output: context.privacy.describeStructured({
          kind: "tool-output",
          value: payload.tool_response,
          label: payload.tool_name,
        }),
      });
      break;

    case "PostToolUseFailure":
      factory.build({
        type: "tool.end",
        toolCallId: payload.tool_use_id,
        toolName: payload.tool_name,
        outcome: "error",
        ...targetHintFor(payload.tool_name, payload.tool_input),
        output: context.privacy.describeStructured({
          kind: "tool-output",
          value: payload.tool_error,
          label: payload.tool_name,
        }),
      });
      break;

    case "PermissionRequest":
      // The canonical model has no dedicated "permission requested" event: a
      // decision here either becomes a normal PreToolUse/PostToolUse pair (if
      // allowed) or the tool call never happens at all (if denied), so there
      // is nothing distinct to telemeter yet.
      return {
        status: "ignored",
        reason: "permission requests carry no telemetry independent of the tool call they gate",
      };

    case "SubagentStart":
      factory.build({
        type: "subagent.start",
        subagentInvocationId: subagentInvocationIdFor(context, payload.session_id, payload.agent_id),
        subagentType: payload.agent_type,
        delegationDepth: 1,
      });
      break;

    case "SubagentStop": {
      // The subagent's tokens (attached from its own transcript, issue #68) are
      // reported on a generation inside the subagent, where metrics and receivers
      // count generation spend, and nowhere else: not on the subagent span, which
      // would restate them, and not on the parent turn, which never sums sidechain
      // requests. The model is the subagent's own; the session's would be a guess.
      // With per-request records, each request is a generation of its own inside
      // the subagent, and the run's generation spans them without restating their usage.
      const plan = planRequests(payload.usage_requests);
      const usage = plan === undefined ? withPartialUsage(extractedUsage ?? payload.usage, payload.usage_partial) : {};
      if (plan !== undefined || usage.usage !== undefined || payload.model !== undefined) {
        // Replay-stable for the once-per-run stop, which is also what delivery
        // deduplicates on (`delivery.ts`): a reclaimed delivery folds into the
        // same generation instead of opening a second one. A hook-continued stop
        // repeats `agent_id`, so it needs the sequence to be a generation of its own.
        const generationId = context.ids.newOpaqueId([
          "claude-subagent-generation",
          payload.session_id,
          payload.agent_id,
          ...(payload.stop_hook_active === true ? [String(input.sequenceBase)] : []),
        ]);
        const models = generationModels(payload.model, undefined);
        factory.build({
          type: "generation.start",
        ...generationOwner,
          generationId,
          model: models.request,
          ...(plan === undefined ? {} : { occurredAt: plan.earliestStart }),
        });
        if (plan !== undefined) {
          buildRequestGenerations(plan, models.response);
        }
        factory.build({
          type: "generation.end",
        ...generationOwner,
          generationId,
          model: models.response,
          outcome: "ok",
          outputContent: [
            payload.last_assistant_message === undefined
              ? context.privacy.describeUnavailableContent({ kind: "response", role: "assistant" })
              : context.privacy.describeContent({
                  kind: "response",
                  role: "assistant",
                  text: payload.last_assistant_message,
                }),
          ],
          ...usage,
        });
      }
      factory.build({
        type: "subagent.end",
        subagentInvocationId: subagentInvocationIdFor(context, payload.session_id, payload.agent_id),
        outcome: "ok",
      });
      break;
    }

    case "PreCompact":
      // Fires before compaction runs; the completed operation is reported once at
      // PostCompact instead. Claude Code reports no token count on either
      // compaction callback (docs/claude-code-usage-contract.md, finding 6), so
      // nothing is lost by ignoring this edge — but a *harness* may have attached
      // a before-figure here, and dropping that silently is what made
      // ADAPTER-NOTE-002 look like a plumbing gap. It is an exclusion, so it says
      // so: carrying the figure to PostCompact would need cross-invocation state
      // an adapter must not hold (ADR 0006), and the same harness can attach it to
      // PostCompact, where one callback carries both ends.
      // Kept inside the 160 characters an ignore reason survives at the log
      // boundary, so the remedy is not the part that gets truncated away.
      return {
        status: "ignored",
        reason:
          payload.context_tokens_before === undefined
            ? "compaction is reported once it completes, at PostCompact"
            : "contextTokensBefore is an explicit exclusion for this provider: attach " +
              "context_tokens_before to PostCompact, which carries both ends in one callback",
      };

    case "PostCompact":
      factory.build({
        type: "compaction.performed",
        trigger: mapCompactTrigger(payload.trigger ?? payload.compact_trigger),
        ...(payload.context_tokens_before === undefined ? {} : { contextTokensBefore: payload.context_tokens_before }),
        ...(payload.context_tokens_after === undefined ? {} : { contextTokensAfter: payload.context_tokens_after }),
        ...(payload.dropped_message_count === undefined ? {} : { droppedMessageCount: payload.dropped_message_count }),
        ...withUsage(payload.usage),
      });
      break;

    case "Stop": {
      const generationId = context.ids.newOpaqueId([
        "claude-generation",
        payload.session_id,
        payload.prompt_id ?? String(input.sequenceBase),
      ]);
      const assistantText = extractClaudeAssistantText(normalizedPayload);
      const models = generationModels(payload.model, input.sessionModel);
      const plan = planRequests(payload.usage_requests);
      factory.build({
        type: "generation.start",
        ...generationOwner,
        generationId,
        model: models.request,
        ...startOfTurn(turnStartFor(payload.stop_hook_active), plan),
      });
      if (plan !== undefined) {
        buildRequestGenerations(plan, models.response);
      }
      factory.build({
        type: "generation.end",
        ...generationOwner,
        generationId,
        model: models.response,
        outcome: "ok",
        // Always a response fact: a body when Claude sent text, otherwise a
        // zero-length omitted fact so the log mapping can emit metadata_only
        // instead of a generation.end with no content.kind.
        outputContent: [
          assistantText === undefined
            ? context.privacy.describeUnavailableContent({ kind: "response", role: "assistant" })
            : context.privacy.describeContent({
                kind: "response",
                role: "assistant",
                text: assistantText,
              }),
        ],
        // The requests carry the turn's usage; restating it here would count it twice.
        ...(plan === undefined ? withPartialUsage(extractedUsage ?? payload.usage, payload.usage_partial) : {}),
      });
      break;
    }

    case "StopFailure": {
      const generationId = context.ids.newOpaqueId([
        "claude-generation",
        payload.session_id,
        payload.prompt_id ?? String(input.sequenceBase),
      ]);
      const assistantText = extractClaudeAssistantText(normalizedPayload);
      const models = generationModels(payload.model, input.sessionModel);
      const plan = planRequests(payload.usage_requests);
      factory.build({
        type: "generation.start",
        ...generationOwner,
        generationId,
        model: models.request,
        ...startOfTurn(turnStartFor(undefined), plan),
      });
      if (plan !== undefined) {
        buildRequestGenerations(plan, models.response);
      }
      factory.build({
        type: "generation.end",
        ...generationOwner,
        generationId,
        model: models.response,
        outcome: mapStopFailureOutcome(payload.error_type),
        stopReason: payload.error_type,
        ...(assistantText === undefined
          ? {}
          : {
              outputContent: [
                context.privacy.describeContent({
                  kind: "response",
                  role: "assistant",
                  text: assistantText,
                }),
              ],
            }),
        ...(plan === undefined ? withPartialUsage(extractedUsage ?? payload.usage, payload.usage_partial) : {}),
      });
      break;
    }
  }

  const targetHints = factory.targetHints();
  const requestToolHints = factory.requestToolHints();
  return {
    status: "parsed",
    events: factory.events(),
    ...(warnings.length === 0 ? {} : { warnings }),
    ...(targetHints.size === 0 ? {} : { targetHints }),
    ...(requestToolHints.size === 0 ? {} : { requestToolHints }),
    ...(payload.cwd === undefined || payload.cwd.length === 0 ? {} : { workspaceDirectory: payload.cwd }),
  };
};
