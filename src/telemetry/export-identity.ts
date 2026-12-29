import type { Attributes } from "@opentelemetry/api";
import type { Resource } from "@opentelemetry/resources";

import { isTargetedEvent, type AttributionSource, type CanonicalEvent } from "../model/events.js";
import type { CanonicalUsage } from "../model/usage.js";
import {
  ATTR_FACTORY_ATTEMPT_ID,
  ATTR_GEN_AI_CONVERSATION_ID,
  ATTR_OTELHOOK_ATTRIBUTION_SOURCE,
  ATTR_OTELHOOK_CACHE_CREATION_1H_INPUT_TOKENS,
  ATTR_OTELHOOK_INVOCATION_ID,
  ATTR_OTELHOOK_PROMPT_ID,
  ATTR_OTELHOOK_PROVIDER_ID,
  ATTR_OTELHOOK_PROVIDER_VERSION,
  ATTR_OTELHOOK_SESSION_ID,
  ATTR_OTELHOOK_SUBAGENT_ID,
  ATTR_OTELHOOK_SUBAGENT_TYPE,
  ATTR_OTELHOOK_TARGET_REPOSITORY_ID,
  ATTR_OTELHOOK_TARGET_SOURCE,
  ATTR_OTELHOOK_TARGET_WORKSPACE_ID,
  ATTR_OTELHOOK_TARGET_WORKTREE_KIND,
  ATTR_OTELHOOK_USAGE_PARTIAL,
  ATTR_OTELHOOK_USAGE_TEMPORALITY,
  ATTR_OTELHOOK_WORKSPACE_ID,
  ATTR_PARENT_SPAN_ID,
  ATTR_SESSION_ID,
  ATTR_SPAN_ID,
  ATTR_TRACE_ID,
  ATTR_VCS_REF_HEAD_NAME,
  EXTERNAL_SESSION_KEY_ATTRIBUTES,
} from "./attribute-names.js";

// Re-exported so existing importers keep one binding with the semconv entry.
export {
  ATTR_GEN_AI_CONVERSATION_ID,
  ATTR_OTELHOOK_ATTRIBUTION_SOURCE,
  ATTR_OTELHOOK_PROMPT_ID,
  ATTR_OTELHOOK_SESSION_ID,
  ATTR_OTELHOOK_SUBAGENT_ID,
  ATTR_OTELHOOK_SUBAGENT_TYPE,
  ATTR_OTELHOOK_TARGET_REPOSITORY_ID,
  ATTR_OTELHOOK_TARGET_SOURCE,
  ATTR_OTELHOOK_TARGET_WORKSPACE_ID,
  ATTR_OTELHOOK_TARGET_WORKTREE_KIND,
  ATTR_OTELHOOK_USAGE_TEMPORALITY,
  ATTR_PARENT_SPAN_ID,
  ATTR_SPAN_ID,
  ATTR_TRACE_ID,
  ATTR_VCS_REF_HEAD_NAME,
  EXTERNAL_SESSION_KEY_ATTRIBUTES,
} from "./attribute-names.js";

export const TRACE_ID_HEX_PATTERN = /^[0-9a-f]{32}$/;
export const SPAN_ID_HEX_PATTERN = /^[0-9a-f]{16}$/;

const declaresWork = (attributes: Readonly<Record<string, unknown>> | undefined): boolean =>
  attributes?.[ATTR_FACTORY_ATTEMPT_ID] !== undefined;

const isFactoryKey = (key: string): boolean => key === "factory" || key.startsWith("factory.");

/** Prompt id and subagent type of a generation edge; empty for anything else. */
export const generationOwnerAttributes = (event: CanonicalEvent): Attributes =>
  event.type === "generation.start" || event.type === "generation.end"
    ? {
        ...(event.promptId === undefined ? {} : { [ATTR_OTELHOOK_PROMPT_ID]: event.promptId }),
        ...(event.subagentType === undefined ? {} : { [ATTR_OTELHOOK_SUBAGENT_TYPE]: event.subagentType }),
      }
    : {};

/** Generation-only details shared by spans and log records. */
export const generationUsageDetails = (event: CanonicalEvent | undefined): Attributes => {
  if (event?.type !== "generation.end" || event.usage === undefined) {
    return {};
  }
  const hourly = event.cacheCreation1hInputTokens;
  return {
    ...(event.usagePartial === undefined ? {} : { [ATTR_OTELHOOK_USAGE_PARTIAL]: event.usagePartial }),
    ...(hourly === undefined || hourly > event.usage.cacheCreationInputTokens
      ? {}
      : { [ATTR_OTELHOOK_CACHE_CREATION_1H_INPUT_TOKENS]: hourly }),
  };
};

/** Target attributes for a targeted event; empty when the core resolved none. */
export const targetAttributes = (event: CanonicalEvent): Attributes => {
  if (!isTargetedEvent(event) || event.target === undefined) {
    return {};
  }
  const { target } = event;
  return {
    [ATTR_OTELHOOK_TARGET_WORKSPACE_ID]: target.workspaceId,
    [ATTR_OTELHOOK_TARGET_SOURCE]: target.source,
    ...(target.vcsBranchName === undefined ? {} : { [ATTR_VCS_REF_HEAD_NAME]: target.vcsBranchName }),
    ...(target.repositoryId === undefined
      ? {}
      : { [ATTR_OTELHOOK_TARGET_REPOSITORY_ID]: target.repositoryId }),
    ...(target.worktreeKind === undefined
      ? {}
      : { [ATTR_OTELHOOK_TARGET_WORKTREE_KIND]: target.worktreeKind }),
  };
};

/** Temporality of reported usage, so a consumer never sums running totals. */
export const usageTemporalityAttributes = (usage: CanonicalUsage | undefined): Attributes =>
  usage === undefined ? {} : { [ATTR_OTELHOOK_USAGE_TEMPORALITY]: usage.temporality };

const isPrimitiveAttribute = (value: unknown): value is string | number | boolean =>
  typeof value === "string" || typeof value === "number" || typeof value === "boolean";

/**
 * Resource attribute namespaces a launcher puts on the process that are also
 * copied onto every span and log record.
 *
 * Many backends index only record attributes (filters, search, dashboards), so a
 * value that exists only on the Resource is invisible there. Copied:
 *
 * - `har.*` — attributes earlier launchers send;
 * - `factory.*` — the Factory Commits telemetry profile (work unit, slot, …),
 *   **except** `factory.local.*`, which the profile defines as local-only: it
 *   stays on the Resource and never reaches a record;
 * - `vcs.*` — OpenTelemetry VCS attributes. An event's own resolved target
 *   (ADR 0008) still wins for the keys it sets, such as `vcs.ref.head.name`.
 *
 * `session.id` is not copied: it is resolved separately (see
 * `resolveExportedSessionId`), so a resource value cannot overwrite the
 * trimmed, resolved one.
 */
export const PASSTHROUGH_RESOURCE_PREFIXES: readonly string[] = Object.freeze(["har.", "factory.", "vcs."]);
/** Local-only profile namespace: never copied from the Resource onto records. */
export const LOCAL_ONLY_RESOURCE_PREFIX = "factory.local.";

const isPassthroughKey = (key: string): boolean =>
  PASSTHROUGH_RESOURCE_PREFIXES.some((prefix) => key.startsWith(prefix)) &&
  !key.startsWith(LOCAL_ONLY_RESOURCE_PREFIX) &&
  key !== "factory.local";

/**
 * Primitive resource attributes to copy onto every log and span record.
 *
 * Only the namespaces in `PASSTHROUGH_RESOURCE_PREFIXES` are forwarded, minus
 * `factory.local.*`; nothing is invented when they are absent.
 */
export const passthroughResourceAttributes = (resource: Resource): Attributes => {
  const attributes: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(resource.attributes)) {
    if (isPassthroughKey(key) && isPrimitiveAttribute(value)) {
      attributes[key] = value;
    }
  }
  return attributes;
};

/**
 * Session context attributes the core stamped on this event
 * (`docs/session-context.md`); empty when none applies.
 */
export const contextAttributesOf = (event: CanonicalEvent): Attributes =>
  event.contextAttributes === undefined ? {} : { ...event.contextAttributes };

/**
 * The profile layer of a record: the Resource's passthrough namespaces,
 * overridden key by key by the event's session context.
 *
 * Context wins because it is the more specific and more recent statement: a
 * session that moved from one attempt to another still has the first one in its
 * process environment (and so on the Resource), but its context names the
 * second. Everything otel-hook derives for the event itself — `session.id`,
 * `otelhook.*`, `gen_ai.*`, trace ids, and a resolved worktree target — is
 * layered above this and is never overridden by it.
 *
 * A context that declares work (`factory.attempt.id`) replaces the Resource's
 * whole `factory.*` set — keys it does not set are dropped, so a record never
 * mixes two declarations. One that does not is fill-in, under a Resource that
 * declares work.
 */
export const profileAttributes = (event: CanonicalEvent, resource: Resource): Attributes => {
  const fromResource = passthroughResourceAttributes(resource);
  const context = contextAttributesOf(event);
  // A context that names no attempt is fill-in only: it never replaces the work
  // a Resource declares (`factory.*`), only adds what the Resource lacks.
  if (!declaresWork(context) && declaresWork(fromResource)) {
    const fill: Attributes = {};
    for (const [key, value] of Object.entries(context)) {
      if (!isFactoryKey(key)) {
        fill[key] = value;
      }
    }
    return { ...fromResource, ...fill };
  }
  // A context that declares work replaces the whole `factory.*` set: a Resource
  // key it does not set belongs to another declaration, and no record mixes two.
  if (declaresWork(context)) {
    const rest: Attributes = {};
    for (const [key, value] of Object.entries(fromResource)) {
      if (!isFactoryKey(key)) {
        rest[key] = value;
      }
    }
    return { ...rest, ...context };
  }
  return { ...fromResource, ...context };
};

/**
 * Where the work attributes on a record came from (`otelhook.attribution.source`).
 *
 * The event's own stamp when it declares work; else the Resource when *it*
 * declares work; else whichever contributed anything — the event's stamp, then
 * the Resource's passthrough namespaces; else `none`.
 */
export const attributionSourceOf = (event: CanonicalEvent, resource: Resource): AttributionSource => {
  if (event.attributionSource !== undefined && declaresWork(event.contextAttributes)) {
    return event.attributionSource;
  }
  const fromResource = passthroughResourceAttributes(resource);
  if (declaresWork(fromResource)) {
    return "resource";
  }
  if (event.attributionSource !== undefined) {
    return event.attributionSource;
  }
  if (event.contextAttributes !== undefined && Object.keys(event.contextAttributes).length > 0) {
    // A context stamped by a host's own pipeline, without a source: the session context.
    return "session-context";
  }
  return Object.keys(fromResource).length > 0 ? "resource" : "none";
};

/**
 * Session id to put on `session.id`, preferring an externally supplied key.
 *
 * A launcher supplies the key as a resource attribute (usually through
 * `OTEL_RESOURCE_ATTRIBUTES`): `session.id` first, then the legacy
 * `har.session_key`, then the provider's own session id. The provider's id is
 * never discarded: it is returned separately so callers can emit it as
 * `otelhook.session.id` / `gen_ai.conversation.id`.
 */
export const resolveExportedSessionId = (
  eventSessionId: string,
  resource: Resource,
): { readonly sessionId: string; readonly providerSessionId: string } => {
  for (const key of EXTERNAL_SESSION_KEY_ATTRIBUTES) {
    const supplied = resource.attributes[key];
    if (typeof supplied === "string") {
      const trimmed = supplied.trim();
      if (trimmed.length > 0) {
        return { sessionId: trimmed, providerSessionId: eventSessionId };
      }
    }
  }
  return { sessionId: eventSessionId, providerSessionId: eventSessionId };
};

export type ExportedTraceIds = {
  readonly traceId: string;
  readonly spanId: string;
  readonly parentSpanId?: string;
};

/**
 * Hex-only trace/span attributes. A value that is not W3C hex is omitted
 * rather than stringified — binary blobs must never appear in id fields.
 */
export const hexTraceAttributes = (ids: ExportedTraceIds): Attributes => ({
  ...(TRACE_ID_HEX_PATTERN.test(ids.traceId) ? { [ATTR_TRACE_ID]: ids.traceId } : {}),
  ...(SPAN_ID_HEX_PATTERN.test(ids.spanId) ? { [ATTR_SPAN_ID]: ids.spanId } : {}),
  ...(ids.parentSpanId !== undefined && SPAN_ID_HEX_PATTERN.test(ids.parentSpanId)
    ? { [ATTR_PARENT_SPAN_ID]: ids.parentSpanId }
    : {}),
});

/**
 * Identity attributes shared by the log and span mappings.
 *
 * `session.id` is the externally supplied session key when the resource carries
 * one (`session.id`, then `har.session_key`), otherwise the provider session id.
 * The provider id is always also emitted under `otelhook.session.id` and
 * `gen_ai.conversation.id`. Profile resource attributes and the event's session
 * context are copied on too, beneath them (see `profileAttributes`).
 */
export const exportIdentityAttributes = (
  event: CanonicalEvent,
  resource: Resource,
  ids: ExportedTraceIds,
): Attributes => {
  const { sessionId, providerSessionId } = resolveExportedSessionId(event.sessionId, resource);
  return {
    // First, so nothing in the profile layer can replace an identity attribute.
    ...profileAttributes(event, resource),
    [ATTR_SESSION_ID]: sessionId,
    [ATTR_OTELHOOK_SESSION_ID]: providerSessionId,
    [ATTR_GEN_AI_CONVERSATION_ID]: providerSessionId,
    [ATTR_OTELHOOK_INVOCATION_ID]: event.invocationId,
    [ATTR_OTELHOOK_PROVIDER_ID]: event.provenance.providerId,
    ...(event.provenance.providerVersion === undefined
      ? {}
      : { [ATTR_OTELHOOK_PROVIDER_VERSION]: event.provenance.providerVersion }),
    [ATTR_OTELHOOK_WORKSPACE_ID]: event.workspace.workspaceId,
    ...(event.subagentId === undefined ? {} : { [ATTR_OTELHOOK_SUBAGENT_ID]: event.subagentId }),
    [ATTR_OTELHOOK_ATTRIBUTION_SOURCE]: attributionSourceOf(event, resource),
    ...hexTraceAttributes(ids),
  };
};
