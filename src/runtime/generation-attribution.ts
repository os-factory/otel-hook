import { createHash } from "node:crypto";

import type { CanonicalEvent } from "../model/events.js";
import type { EventId } from "../model/primitives.js";
import type { RequestToolHint } from "../model/target.js";
import type { WorktreeContext, WorktreeLocator } from "./ports.js";
import { absolutePathsOf } from "./target-resolution.js";
import { declaresWork } from "./work-context.js";

/**
 * Per-request attribution of model generations (ADR 0008/0009, Wave 2).
 *
 * A model request names no worktree, but the tool calls it made do, and so does
 * the place its agent last wrote in. This module turns an adapter's in-process
 * request hints into declared worktree contexts (through the same
 * {@link WorktreeLocator} as tool targets) and works out, per generation:
 *
 * - `request-tools`: the request's own tool calls (reads or writes) land in
 *   exactly one worktree that declares work;
 * - `agent-place`: the last worktree that declares work this agent *wrote* in
 *   before the request. Reads never move it. A subagent's place spans its whole
 *   life — a request before its first write takes the place its first write
 *   establishes; a main thread's place spans the current prompt only.
 *
 * The remaining rules (`session-home`, `session-context`, `parent`) are applied
 * by `stampAttribution`. Nothing here exports a path: the result is attribute
 * maps already screened by the locator.
 */

/** One request tool call, resolved: whether it wrote, and the declared context it landed in. */
export type ResolvedRequestTool = {
  readonly write: boolean;
  readonly context?: WorktreeContext;
};

/** The work an agent last wrote in, as persisted between invocations. */
export type AgentPlace = {
  readonly attributes: Readonly<Record<string, string | number | boolean>>;
  /** For a main thread: the prompt the place belongs to. */
  readonly promptId?: string;
};

/** The main thread's place scope. */
export const MAIN_THREAD_PLACE_SCOPE = "main";

/**
 * The place scope of an event's agent: `main`, or an opaque digest of the
 * subagent id — the same shape as the transcript cursor's scope, never the id.
 */
export const placeScopeOf = (event: CanonicalEvent): string =>
  event.subagentId === undefined
    ? MAIN_THREAD_PLACE_SCOPE
    : `agent-${createHash("sha256").update(event.subagentId, "utf8").digest("hex").slice(0, 32)}`;

const isGeneration = (event: CanonicalEvent): boolean =>
  event.type === "generation.start" || event.type === "generation.end";

/**
 * Resolve every request hint through the locator, within one time budget.
 * Tool calls still unresolved when it runs out resolve to no context. Never
 * throws or rejects.
 */
export const resolveRequestTools = async (
  hints: ReadonlyMap<EventId, readonly RequestToolHint[]>,
  locator: WorktreeLocator,
  budgetMillis: number,
): Promise<ReadonlyMap<EventId, readonly ResolvedRequestTool[]>> => {
  const contexts = new Map<string, WorktreeContext | undefined>();
  const unique = new Set<string>();
  for (const tools of hints.values()) {
    for (const tool of tools) {
      const paths = absolutePathsOf(tool.hint);
      const first = paths?.[0];
      if (first !== undefined) {
        unique.add(first);
      }
    }
  }
  const work = Promise.all(
    [...unique].map(async (absolutePath) => {
      try {
        const located = await locator.locate(absolutePath);
        contexts.set(absolutePath, located?.workContext);
      } catch {
        contexts.set(absolutePath, undefined);
      }
    }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, Math.max(0, budgetMillis));
    timer.unref?.();
  });
  await Promise.race([work, deadline]);
  if (timer !== undefined) {
    clearTimeout(timer);
  }
  const settled = new Map(contexts);
  const resolved = new Map<EventId, readonly ResolvedRequestTool[]>();
  for (const [eventId, tools] of hints) {
    resolved.set(
      eventId,
      tools.map((tool): ResolvedRequestTool => {
        const first = absolutePathsOf(tool.hint)?.[0];
        const context = first === undefined ? undefined : settled.get(first);
        return context === undefined
          ? { write: tool.write }
          : { write: tool.write, context };
      }),
    );
  }
  return resolved;
};

export type GenerationAttributionPlan = {
  /** Generations whose request tools land in exactly one declaring worktree. */
  readonly requestContexts: ReadonlyMap<
    EventId,
    Readonly<Record<string, string | number | boolean>>
  >;
  /** Generations that take their agent's place. */
  readonly placeContexts: ReadonlyMap<
    EventId,
    Readonly<Record<string, string | number | boolean>>
  >;
  /** Each scope's place after this batch, to persist; only scopes whose place this batch set or kept. */
  readonly finalPlaces: ReadonlyMap<string, AgentPlace>;
};

type Group = {
  readonly eventIds: EventId[];
  endAt: number;
  readonly order: number;
  readonly scope: string;
  readonly isSubagent: boolean;
  promptId?: string;
  tools?: readonly ResolvedRequestTool[];
};

const attemptOf = (attributes: Readonly<Record<string, unknown>>): string =>
  String(attributes["factory.attempt.id"]);

/**
 * Work out `request-tools` and `agent-place` for every generation of a batch.
 *
 * Generations are grouped by `generationId` (a start and its end share one
 * answer) and ordered by when they ended. `storedPlaces` are the places
 * persisted by earlier invocations, by scope; a main thread's stored place
 * applies only to the prompt it was set in.
 */
export const planGenerationAttribution = (
  events: readonly CanonicalEvent[],
  tools: ReadonlyMap<EventId, readonly ResolvedRequestTool[]>,
  storedPlaces: ReadonlyMap<string, AgentPlace>,
): GenerationAttributionPlan => {
  const groups = new Map<string, Group>();
  let order = 0;
  for (const event of events) {
    if (event.type !== "generation.start" && event.type !== "generation.end") {
      continue;
    }
    const scope = placeScopeOf(event);
    const key = `${scope}\u0000${event.generationId}`;
    let group = groups.get(key);
    if (group === undefined) {
      group = {
        eventIds: [],
        endAt: event.occurredAt,
        order: (order += 1),
        scope,
        isSubagent: event.subagentId !== undefined,
      };
      groups.set(key, group);
    }
    group.eventIds.push(event.eventId);
    group.endAt = Math.max(group.endAt, event.occurredAt);
    if (group.promptId === undefined && event.promptId !== undefined) {
      group.promptId = event.promptId;
    }
    const own = tools.get(event.eventId);
    if (group.tools === undefined && own !== undefined) {
      group.tools = own;
    }
  }

  const requestContexts = new Map<
    EventId,
    Readonly<Record<string, string | number | boolean>>
  >();
  const placeContexts = new Map<
    EventId,
    Readonly<Record<string, string | number | boolean>>
  >();
  const finalPlaces = new Map<string, AgentPlace>();

  // request-tools: exactly one declared attempt among the request's tool calls.
  for (const group of groups.values()) {
    const declaring = (group.tools ?? []).flatMap((tool) =>
      tool.context !== undefined && declaresWork(tool.context.attributes)
        ? [tool.context.attributes]
        : [],
    );
    const attempts = new Set(declaring.map(attemptOf));
    const only = declaring[0];
    if (attempts.size === 1 && only !== undefined) {
      for (const eventId of group.eventIds) {
        requestContexts.set(eventId, only);
      }
    }
  }

  // agent-place, per scope, in the order the requests ended.
  const byScope = new Map<string, Group[]>();
  for (const group of groups.values()) {
    const list = byScope.get(group.scope) ?? [];
    list.push(group);
    byScope.set(group.scope, list);
  }
  for (const [scope, list] of byScope) {
    list.sort((a, b) => a.endAt - b.endAt || a.order - b.order);
    const stored = storedPlaces.get(scope);
    let place: AgentPlace | undefined;
    let placePrompt: string | undefined;
    const before: (AgentPlace | undefined)[] = [];
    for (const group of list) {
      if (!group.isSubagent) {
        // A main thread's place lives within one prompt.
        if (place !== undefined && placePrompt !== group.promptId) {
          place = undefined;
        }
        if (
          place === undefined &&
          stored !== undefined &&
          stored.promptId !== undefined
        ) {
          place = stored.promptId === group.promptId ? stored : undefined;
        }
      } else if (place === undefined && stored !== undefined) {
        place = stored;
      }
      placePrompt = group.promptId;
      before.push(place);
      // The request's own writes move the place for the requests after it.
      for (const tool of group.tools ?? []) {
        if (
          tool.write &&
          tool.context !== undefined &&
          declaresWork(tool.context.attributes)
        ) {
          place = {
            attributes: tool.context.attributes,
            ...(group.isSubagent || group.promptId === undefined
              ? {}
              : { promptId: group.promptId }),
          };
        }
      }
    }
    list.forEach((group, index) => {
      let applied = before[index];
      if (applied === undefined && group.isSubagent) {
        // A subagent's place spans its whole life: a request before its first
        // write takes the place that write establishes.
        applied =
          before
            .slice(index + 1)
            .find((candidate) => candidate !== undefined) ?? place;
      }
      if (applied !== undefined) {
        for (const eventId of group.eventIds) {
          placeContexts.set(eventId, applied.attributes);
        }
      }
    });
    if (place !== undefined) {
      finalPlaces.set(scope, place);
    }
  }
  return { requestContexts, placeContexts, finalPlaces };
};

/** Whether a batch has any generation to attribute per request. */
export const hasGenerations = (events: readonly CanonicalEvent[]): boolean =>
  events.some(isGeneration);
