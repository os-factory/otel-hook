import { resourceFromAttributes, type Resource } from "@opentelemetry/resources";
import type { Attributes } from "@opentelemetry/api";

import {
  checkResourceAttributeKey,
  isReservedResourceAttributeKey,
  MAX_RESOURCE_ATTRIBUTE_VALUE_LENGTH,
  MAX_RESOURCE_ATTRIBUTES,
  sanitizeResourceAttributes,
} from "../config/resource-attributes.js";
import type { ExporterPolicy } from "../config/schema.js";
import type { CanonicalEvent } from "../model/events.js";
import { MAX_IDENTIFIER_LENGTH } from "../model/primitives.js";

/**
 * The OTLP `Resource` every record of a signal is exported under.
 *
 * Shared by the trace and log sinks rather than written twice: a resource carries
 * the service identity, so two sinks disagreeing about how it is built or
 * re-validated would attribute the same installation's two signals to two
 * services — and the divergence would only be visible in a backend, long after.
 */

/**
 * Resource for the live path, from exporter policy.
 *
 * Custom attributes first, then service identity: spread order makes the policy
 * fields structurally unoverridable. `sanitizeResourceAttributes` already drops
 * the reserved keys, so this is belt-and-braces for a caller who hand-built an
 * `ExporterPolicy` without running it through the schema — but between them,
 * `service.name` can only ever come from policy.
 */
export const resourceFromExporterPolicy = (policy: ExporterPolicy): Resource =>
  resourceFromAttributes({
    ...sanitizeResourceAttributes(policy.resourceAttributes),
    "service.name": policy.serviceName,
    ...(policy.serviceNamespace === undefined
      ? {}
      : { "service.namespace": policy.serviceNamespace }),
  });

/**
 * A spool file is a plain JSON file in a state directory, so everything read back
 * out of one is untrusted input — it can be hand-edited, truncated, or written by
 * an older release with a different schema. These bounds mirror the live path's,
 * because "what the exporter would have refused from a flag" and "what it accepts
 * from disk" diverging is the whole vulnerability.
 */
const isReplayableValue = (value: unknown): value is string | number | boolean =>
  (typeof value === "string" && value.length <= MAX_RESOURCE_ATTRIBUTE_VALUE_LENGTH) ||
  (typeof value === "number" && Number.isFinite(value)) ||
  typeof value === "boolean";

/**
 * Validate a service identity read back from a spool file.
 *
 * `service.name` decides which service every replayed record is attributed to, so
 * a spool that could set it freely could attribute this installation's telemetry
 * to somebody else's service — the one resource field where a forged value is a
 * reporting-integrity problem rather than a cosmetic one. It is therefore held to
 * the same contract as the typed policy field: a non-empty string within
 * {@link MAX_IDENTIFIER_LENGTH}. Anything else is not "replayed as recorded", it is
 * discarded in favour of the draining process's own policy.
 */
const replayableServiceIdentity = (value: unknown): string | undefined =>
  typeof value === "string" && value.length > 0 && value.length <= MAX_IDENTIFIER_LENGTH
    ? value
    : undefined;

/**
 * Rebuild the resource a spooled batch was recorded with.
 *
 * A recorded `service.name` is a fact about the process that made the observation,
 * not about the one draining the spool, so a *valid* one is replayed as recorded.
 * But every field is re-validated on the way out, at the same bounds the live path
 * enforces: custom keys must pass {@link checkResourceAttributeKey} (which refuses
 * reserved and secret-looking names), values must be primitives within the length
 * bound, the custom count is capped, and the two reserved service fields must look
 * like the identifiers they are. A batch that fails the service check falls back to
 * the live policy rather than exporting with no service identity, because a resource
 * without `service.name` is rejected or bucketed as "unknown_service" by most
 * collectors — losing the batch to a tampered byte would make the validation itself
 * the outage.
 */
export const replayResource = (attributes: Attributes, policy: ExporterPolicy): Resource => {
  const safe: Record<string, string | number | boolean> = {};
  let customCount = 0;
  for (const [key, value] of Object.entries(attributes)) {
    if (isReservedResourceAttributeKey(key)) {
      // Handled below against the policy fallback, never copied verbatim.
      continue;
    }
    if (!isReplayableValue(value)) {
      continue;
    }
    if (checkResourceAttributeKey(key) !== undefined || customCount >= MAX_RESOURCE_ATTRIBUTES) {
      continue;
    }
    customCount += 1;
    safe[key] = value;
  }

  // Reserved keys last and unconditionally, so a spooled custom attribute can
  // never occupy the slot a service field is about to be written into.
  const recordedName = replayableServiceIdentity(attributes["service.name"]);
  const recordedNamespace = replayableServiceIdentity(attributes["service.namespace"]);
  safe["service.name"] = recordedName ?? policy.serviceName;
  const namespace = recordedNamespace ?? policy.serviceNamespace;
  if (namespace !== undefined) {
    safe["service.namespace"] = namespace;
  }

  return resourceFromAttributes(safe);
};

/**
 * The session context attributes every event of a batch agrees on.
 *
 * The core stamps one invocation's events from one context file, so a batch
 * normally agrees on everything. Should two events disagree on a key (a segment
 * boundary inside one callback), or one event lack it, the key is left out: the
 * Resource is shared by the whole batch and must not state a value one of its
 * records contradicts. Each record still carries its own value.
 */
export const agreedContextAttributes = (
  events: readonly CanonicalEvent[],
): Readonly<Record<string, string | number | boolean>> => {
  const [first, ...rest] = events;
  if (first?.contextAttributes === undefined) {
    return {};
  }
  const agreed: Record<string, string | number | boolean> = { ...first.contextAttributes };
  for (const event of rest) {
    for (const key of Object.keys(agreed)) {
      if (event.contextAttributes?.[key] !== agreed[key]) {
        delete agreed[key];
      }
    }
  }
  return agreed;
};

/**
 * The Resource a batch is exported under, with session context applied.
 *
 * Context overrides only keys the Resource already carries — a stale
 * `factory.attempt.id` from the process environment, say — so the Resource and
 * the records say the same thing to a backend that reads either. It adds no new
 * key: the Resource describes the producer, and the context's own keys are on
 * every record already. Service identity is never touched (context cannot carry
 * it). A context that names a `factory.attempt.id` replaces the Resource's
 * whole `factory.*` set: Resource `factory.*` keys it does not set are removed.
 * One that names none leaves the Resource's `factory.*` alone when the Resource
 * names an attempt. Returns the input unchanged
 * when nothing applies.
 */
export const resourceWithContext = (
  resource: Resource,
  context: Readonly<Record<string, string | number | boolean>>,
): Resource => {
  const overrides: Record<string, string | number | boolean> = {};
  // A context that names no attempt never replaces work the Resource declares.
  const fillInOnly =
    context["factory.attempt.id"] === undefined && resource.attributes["factory.attempt.id"] !== undefined;
  for (const [key, value] of Object.entries(context)) {
    if (fillInOnly && (key === "factory" || key.startsWith("factory."))) {
      continue;
    }
    if (
      Object.hasOwn(resource.attributes, key) &&
      !isReservedResourceAttributeKey(key) &&
      resource.attributes[key] !== value
    ) {
      overrides[key] = value;
    }
  }
  // A context that declares work replaces the Resource's whole `factory.*` set.
  const dropped =
    context["factory.attempt.id"] === undefined
      ? []
      : Object.keys(resource.attributes).filter(
          (key) => (key === "factory" || key.startsWith("factory.")) && !Object.hasOwn(context, key),
        );
  if (Object.keys(overrides).length === 0 && dropped.length === 0) {
    return resource;
  }
  const attributes = { ...resource.attributes, ...overrides };
  for (const key of dropped) {
    delete attributes[key];
  }
  return resourceFromAttributes(attributes);
};
