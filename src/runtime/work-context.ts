import * as path from "node:path";

import { z } from "zod";

import { ATTR_VCS_REPOSITORY_URL_FULL } from "../config/repository-key.js";
import { ATTR_FACTORY_ATTEMPT_ID } from "../telemetry/attribute-names.js";
import { isTargetedEvent, type CanonicalEvent } from "../model/events.js";
import type { AttributionSource } from "../model/events.js";
import type { EventId } from "../model/primitives.js";
import type { SessionContextSegment, WorktreeContext } from "./ports.js";
import {
  readBoundedTextFile,
  sanitizeSessionContextAttributes,
  segmentInForce,
} from "./session-context.js";

/**
 * Worktree context: attributes a harness declares for one git worktree (or for
 * its whole repository) in a file inside that worktree's git directory, and the
 * core step that decides, per event, which declaration a record carries.
 *
 * ```text
 * <git dir>/work-context.json
 * { "version": 1, "scope": "worktree" | "repository",
 *   "writtenAt": "<ISO-8601>", "attributes": { "k": "v" } }
 * ```
 *
 * The file lives in the git directory, so it is never committed, survives a
 * branch rename, and disappears with the worktree. It is only ever looked up for
 * a worktree the locator already resolved (ADR 0008): the worktree's own git dir
 * first, then the repository's common git dir. otel-hook applies the attribute
 * map; what the attributes mean is the harness's business.
 *
 * Fail-open throughout: missing, unreadable, oversized, invalid JSON, or wrong
 * version is treated as absent.
 */

/** File name inside a git dir. */
export const WORK_CONTEXT_FILE_NAME = "work-context.json";

/** The only file format version this build reads. */
export const WORK_CONTEXT_FILE_VERSION = 1 as const;

/** Largest file read; anything bigger is ignored rather than truncated. */
export const MAX_WORK_CONTEXT_BYTES = 16 * 1024;

/** The attribute whose presence makes a context *declare work*. */
export { ATTR_FACTORY_ATTEMPT_ID };

/**
 * Keys a worktree context may never set, beyond those session context refuses:
 * the branch is read from git itself and changes without the harness knowing,
 * so a declared one could only go stale.
 */
const WORK_CONTEXT_EXCLUDED_KEYS: ReadonlySet<string> = new Set([
  "vcs.ref.head.name",
]);

const workContextFileSchema = z.object({
  version: z.literal(WORK_CONTEXT_FILE_VERSION),
  scope: z.enum(["worktree", "repository"]),
  writtenAt: z.string().max(64).optional(),
  attributes: z.record(z.string(), z.unknown()),
});

/**
 * Parse a decoded `work-context.json` into a screened context, or `undefined`.
 *
 * Attributes are screened like a session context segment's
 * (`sanitizeSessionContextAttributes`), minus `vcs.ref.head.name`. A
 * `repository`-scope file keeps `vcs.repository.url.full` only: it describes the
 * repository, never a piece of work. A context left with no attribute is no
 * context. Unknown top-level fields are ignored.
 */
export const parseWorkContextFile = (
  value: unknown,
): WorktreeContext | undefined => {
  const parsed = workContextFileSchema.safeParse(value);
  if (!parsed.success) {
    return undefined;
  }
  const screened = sanitizeSessionContextAttributes(parsed.data.attributes);
  const attributes: Record<string, string | number | boolean> = {};
  for (const [key, attribute] of Object.entries(screened)) {
    if (WORK_CONTEXT_EXCLUDED_KEYS.has(key)) {
      continue;
    }
    if (
      parsed.data.scope === "repository" &&
      key !== ATTR_VCS_REPOSITORY_URL_FULL
    ) {
      continue;
    }
    attributes[key] = attribute;
  }
  if (Object.keys(attributes).length === 0) {
    return undefined;
  }
  return { scope: parsed.data.scope, attributes };
};

/** One bounded read and parse of `<gitDir>/work-context.json`. Never throws. */
export const readWorkContextFile = async (
  gitDir: string,
): Promise<WorktreeContext | undefined> => {
  try {
    const text = await readBoundedTextFile(
      path.join(gitDir, WORK_CONTEXT_FILE_NAME),
      MAX_WORK_CONTEXT_BYTES,
    );
    if (text === undefined) {
      return undefined;
    }
    return parseWorkContextFile(JSON.parse(text));
  } catch {
    return undefined;
  }
};

/**
 * The context that applies to a worktree: its own git dir's file, else the
 * common git dir's. From the common dir of a *linked* worktree only a
 * `repository`-scope file counts — a `worktree`-scope file there is the main
 * worktree's own declaration and says nothing about this one.
 */
export const readWorktreeContext = async (
  gitDir: string,
  commonDir: string | undefined,
): Promise<WorktreeContext | undefined> => {
  const own = await readWorkContextFile(gitDir);
  if (
    own !== undefined ||
    commonDir === undefined ||
    path.resolve(commonDir) === path.resolve(gitDir)
  ) {
    return own;
  }
  const common = await readWorkContextFile(commonDir);
  return common?.scope === "repository" ? common : undefined;
};

/** Whether an attribute map declares work (names an attempt). */
export const declaresWork = (
  attributes: Readonly<Record<string, unknown>> | undefined,
): boolean => attributes?.[ATTR_FACTORY_ATTEMPT_ID] !== undefined;

const isFactoryKey = (key: string): boolean =>
  key === "factory" || key.startsWith("factory.");

/** One candidate source of a record's profile attributes. */
export type AttributionLayer = {
  readonly source: AttributionSource;
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
};

export type MergedAttribution = {
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  /** Absent when no layer contributed anything. */
  readonly source?: AttributionSource;
};

/**
 * Merge candidate layers, most specific first.
 *
 * - The first layer that declares work (has `factory.attempt.id`) wins every
 *   `factory.*` key; any later layer that declares work describes *other* work
 *   and contributes nothing at all.
 * - Every other layer is fill-in: it adds keys no earlier layer set, and never a
 *   `factory.*` key once some layer declares work.
 * - The source is the declaring layer's, else the first layer that contributed.
 */
export const mergeAttributionLayers = (
  layers: readonly AttributionLayer[],
): MergedAttribution => {
  const declaring = layers.find((layer) => declaresWork(layer.attributes));
  const attributes: Record<string, string | number | boolean> = {};
  let firstContributor: AttributionSource | undefined;
  for (const layer of layers) {
    const isDeclaring = declaresWork(layer.attributes);
    if (isDeclaring && layer !== declaring) {
      continue;
    }
    for (const [key, value] of Object.entries(layer.attributes)) {
      if (Object.hasOwn(attributes, key)) {
        continue;
      }
      if (declaring !== undefined && layer !== declaring && isFactoryKey(key)) {
        continue;
      }
      attributes[key] = value;
      firstContributor ??= layer.source;
    }
  }
  const source = declaring?.source ?? firstContributor;
  return source === undefined ? { attributes } : { attributes, source };
};

/** Events that take the session's home worktree context: the targeted ones and generations. */
export const takesHomeContext = (event: CanonicalEvent): boolean =>
  isTargetedEvent(event) ||
  event.type === "generation.start" ||
  event.type === "generation.end";

export type StampAttributionInput = {
  /** Session context segments (ADR 0009), or `undefined` when none was read. */
  readonly segments?: readonly SessionContextSegment[];
  /**
   * Each subagent's own context segments, by subagent id. A subagent event
   * takes its own segment in force before its session's.
   */
  readonly subagentSegments?: ReadonlyMap<string, readonly SessionContextSegment[]>;
  /** Worktree context of each targeted event's own resolved target. */
  readonly targetContexts?: ReadonlyMap<EventId, WorktreeContext>;
  /** Worktree context of the session's own directory (payload `cwd`). */
  readonly homeContext?: WorktreeContext;
  /**
   * Per-request rules for generations (`planGenerationAttribution`): the one
   * declared worktree a request's tool calls landed in, and its agent's place.
   */
  readonly requestContexts?: ReadonlyMap<
    EventId,
    Readonly<Record<string, string | number | boolean>>
  >;
  readonly placeContexts?: ReadonlyMap<
    EventId,
    Readonly<Record<string, string | number | boolean>>
  >;
  /**
   * When the current turn ends (the latest event of the invocation). A
   * generation with no segment in force takes one that opens after it but by
   * then: the prompt that created the work belongs to it.
   */
  readonly turnEndMillis?: number;
};

const isGeneration = (event: CanonicalEvent): boolean =>
  event.type === "generation.start" || event.type === "generation.end";

const generationKeyOf = (event: CanonicalEvent): string =>
  event.type === "generation.start" || event.type === "generation.end"
    ? `${event.subagentId ?? ""}\u0000${event.generationId}`
    : "";

/**
 * When each generation of a batch is resolved: the time of its `generation.end`
 * when the batch has it. A turn-level generation spans the whole turn, and the
 * session's segment in force when the turn ends is the one that turn belongs to
 * (a turn that launched work and moved the session to another attempt belongs
 * to where the session ended up). A request generation's end is when its
 * response, and the usage it carries, completed.
 */
const generationResolutionTimes = (
  events: readonly CanonicalEvent[],
): ReadonlyMap<string, number> => {
  const times = new Map<string, number>();
  for (const event of events) {
    if (event.type === "generation.end") {
      const key = generationKeyOf(event);
      times.set(
        key,
        Math.max(times.get(key) ?? event.occurredAt, event.occurredAt),
      );
    }
  }
  return times;
};

/** The earliest segment opening after `at` and no later than `until`. */
const segmentOpeningBy = (
  segments: readonly SessionContextSegment[],
  at: number,
  until: number,
): SessionContextSegment | undefined => {
  let best: SessionContextSegment | undefined;
  for (const segment of segments) {
    if (
      segment.from > at &&
      segment.from <= until &&
      (best === undefined || segment.from < best.from)
    ) {
      best = segment;
    }
  }
  return best;
};

/**
 * Stamp each event with its profile attributes and the source they came from,
 * replacing any stamp an event already carried: only this core step sets them.
 *
 * Per event, most specific first:
 *
 * 1. `tool-target` — the worktree context of the event's own resolved target,
 *    when that target came from the tool call (not from the session's directory).
 * 2. `session-home` — the worktree context of the session's directory, for
 *    targeted events and generations.
 * 3. `session-context` — the session context segment in force (ADR 0009).
 *
 * Generations instead take, in order: `request-tools`, `agent-place`
 * (`planGenerationAttribution`), `session-home`, then `session-context` — which
 * for a generation with no segment in force falls forward to one that opens
 * later in the same turn. A subagent event takes the segment in force in its
 * own context file before its session's. A subagent's generation that falls
 * through to the session's own home or context is labelled `parent`: it took
 * its parent session's answer.
 *
 * The Resource is the last layer, applied at export (`profileAttributes`).
 */
export const stampAttribution = (
  events: readonly CanonicalEvent[],
  input: StampAttributionInput,
): readonly CanonicalEvent[] => {
  const resolveAt = generationResolutionTimes(events);
  return events.map((event) => {
    // A generation is resolved once, at its end, and every record of it — span,
    // start and end logs, metric points — carries that one answer.
    const at = isGeneration(event)
      ? (resolveAt.get(generationKeyOf(event)) ?? event.occurredAt)
      : event.occurredAt;
    const {
      contextAttributes: _context,
      attributionSource: _source,
      ...rest
    } = event;
    const layers: AttributionLayer[] = [];
    const generation = isGeneration(event);
    if (generation) {
      const request = input.requestContexts?.get(event.eventId);
      if (request !== undefined) {
        layers.push({ source: "request-tools", attributes: request });
      }
      const place = input.placeContexts?.get(event.eventId);
      if (place !== undefined) {
        layers.push({ source: "agent-place", attributes: place });
      }
    }
    const inherited = generation && event.subagentId !== undefined;
    const inForce = (
      segments: readonly SessionContextSegment[] | undefined,
    ): SessionContextSegment | undefined =>
      segments === undefined
        ? undefined
        : (segmentInForce(segments, at) ??
          (generation && input.turnEndMillis !== undefined
            ? segmentOpeningBy(segments, at, input.turnEndMillis)
            : undefined));
    // A subagent's own context first: a slot it launched is its own, not its
    // session's. Without one in force it takes its session's, as before.
    const own =
      event.subagentId === undefined
        ? undefined
        : inForce(input.subagentSegments?.get(event.subagentId));
    if (
      isTargetedEvent(event) &&
      event.target !== undefined &&
      event.target.source !== "session-cwd"
    ) {
      const target = input.targetContexts?.get(event.eventId);
      if (target !== undefined) {
        layers.push({ source: "tool-target", attributes: target.attributes });
      }
    }
    // The session's own directory: read for the session, or — when it was not —
    // the event's target when that target *is* the session's directory.
    const home =
      input.homeContext ??
      (isTargetedEvent(event) && event.target?.source === "session-cwd"
        ? input.targetContexts?.get(event.eventId)
        : undefined);
    // A subagent's generation has no directory of its own: its own context
    // comes before the session's directory it would otherwise inherit.
    if (inherited && own !== undefined) {
      layers.push({ source: "session-context", attributes: own.attributes });
    }
    if (home !== undefined && takesHomeContext(event)) {
      layers.push({
        source: inherited ? "parent" : "session-home",
        attributes: home.attributes,
      });
    }
    const segment = inherited && own !== undefined ? undefined : (own ?? inForce(input.segments));
    if (segment !== undefined) {
      layers.push({
        source: inherited ? "parent" : "session-context",
        attributes: segment.attributes,
      });
    }
    const merged = mergeAttributionLayers(layers);
    if (
      merged.source === undefined ||
      Object.keys(merged.attributes).length === 0
    ) {
      return _context === undefined && _source === undefined ? event : rest;
    }
    return {
      ...rest,
      contextAttributes: { ...merged.attributes },
      attributionSource: merged.source,
    };
  });
};
