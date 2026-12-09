import { OtelHookError } from "../errors/index.js";
import {
  canonicalEventSchema,
  isTargetedEvent,
  type CanonicalEvent,
  type CompactionPerformedEvent,
  type ErrorRaisedEvent,
  type GenerationEndEvent,
  type GenerationStartEvent,
  type PromptSubmittedEvent,
  type SessionEndEvent,
  type SessionStartEvent,
  type SubagentEndEvent,
  type SubagentStartEvent,
  type ToolEndEvent,
  type ToolStartEvent,
} from "../model/events.js";
import type { InvocationIdentity } from "../model/identity.js";
import type { EventId } from "../model/primitives.js";
import {
  MAX_REQUEST_TOOL_HINTS,
  requestToolHintSchema,
  subagentIdSchema,
  targetHintSchema,
  type RequestToolHint,
  type TargetHint,
} from "../model/target.js";
import { CANONICAL_SCHEMA_VERSION } from "../model/version.js";
import type { ProviderContext } from "./adapter.js";

/** Fields the factory supplies; an adapter never sets them itself. */
type ManagedFields =
  | "schemaVersion"
  | "eventId"
  | "invocationId"
  | "sessionId"
  | "sequence"
  | "provenance"
  | "workspace"
  | "extensions"
  | "subagentId"
  | "contextAttributes"
  | "attributionSource"
  | "target"
  | "occurredAt";

type Draft<TEvent extends CanonicalEvent> = Omit<TEvent, ManagedFields> & {
  /** Defaults to the clock reading at build time. */
  readonly occurredAt?: number;
  /** Sanitized and namespace-checked before it is attached. */
  readonly extensions?: Readonly<Record<string, unknown>>;
  /** Mixed into the derived event id when one event type repeats. */
  readonly idDiscriminator?: string;
  /**
   * Where an event pointed, for the core to resolve into a `target`
   * (ADR 0008). Accepted on `TARGETED_EVENT_TYPES` drafts only; never placed
   * on the event itself.
   */
  readonly targetHint?: TargetHint;
  /**
   * The tool calls of the model request a generation stands for, for the core
   * to resolve (ADR 0008, Wave 2). Accepted on `generation.*` drafts only; never
   * placed on the event itself.
   */
  readonly requestTools?: readonly RequestToolHint[];
};

export type CanonicalEventDraft =
  | Draft<SessionStartEvent>
  | Draft<SessionEndEvent>
  | Draft<PromptSubmittedEvent>
  | Draft<GenerationStartEvent>
  | Draft<GenerationEndEvent>
  | Draft<ToolStartEvent>
  | Draft<ToolEndEvent>
  | Draft<SubagentStartEvent>
  | Draft<SubagentEndEvent>
  | Draft<CompactionPerformedEvent>
  | Draft<ErrorRaisedEvent>;

/**
 * Helper adapters use to emit canonical events.
 *
 * It owns every field that must stay consistent across an invocation —
 * identity, provenance, sequence numbering, derived event ids — so an adapter
 * cannot accidentally renumber a sequence or attach the wrong session. Sequences
 * are consecutive from `sequenceBase`, which keeps derived ids stable on replay.
 */
export interface EventFactory {
  build(draft: CanonicalEventDraft): CanonicalEvent;
  /** Events built so far, in build order. */
  events(): readonly CanonicalEvent[];
  /** Next sequence number that will be assigned. */
  nextSequence(): number;
  /** Extension keys rejected during building, for diagnostics. */
  droppedExtensionKeys(): readonly string[];
  /**
   * Target hints attached to built targeted events, keyed by event id. In-process
   * only: hand this to the core through `ProviderParseResult.targetHints`.
   */
  targetHints(): ReadonlyMap<EventId, TargetHint>;
  /**
   * Request tool hints attached to built generation events, keyed by event id.
   * In-process only: hand this to the core through
   * `ProviderParseResult.requestToolHints`.
   */
  requestToolHints(): ReadonlyMap<EventId, readonly RequestToolHint[]>;
}

export type EventFactoryInput = {
  readonly identity: InvocationIdentity;
  readonly sequenceBase: number;
  readonly context: ProviderContext;
  /**
   * The provider's own id for the subagent this invocation runs inside, stamped
   * on every event built. A value that is not identifier-shaped is dropped rather
   * than failing the event: the event is still true without it.
   */
  readonly subagentId?: string;
};

export const createEventFactory = (input: EventFactoryInput): EventFactory => {
  const { identity, context } = input;
  const built: CanonicalEvent[] = [];
  const dropped: string[] = [];
  const hints = new Map<EventId, TargetHint>();
  const requestHints = new Map<EventId, readonly RequestToolHint[]>();
  let sequence = input.sequenceBase;
  const subagentId =
    input.subagentId !== undefined && subagentIdSchema.safeParse(input.subagentId).success
      ? input.subagentId
      : undefined;

  return {
    build: (draft: CanonicalEventDraft): CanonicalEvent => {
      const { occurredAt, extensions, idDiscriminator, targetHint, requestTools, ...drafted } = draft;
      // Managed fields are stripped even if an untyped caller supplied them: a
      // target is only ever the core's resolution, never an adapter's claim.
      const rest: Omit<typeof drafted, "target" | "subagentId"> = { ...drafted };
      delete (rest as { target?: unknown }).target;
      delete (rest as { subagentId?: unknown }).subagentId;
      // Session context is stamped by the core after parsing, never by an adapter.
      delete (rest as { contextAttributes?: unknown }).contextAttributes;
      delete (rest as { attributionSource?: unknown }).attributionSource;

      const sanitized =
        extensions === undefined
          ? { extensions: {}, droppedKeys: [] as readonly string[] }
          : context.privacy.sanitizeExtensions(extensions);
      dropped.push(...sanitized.droppedKeys);

      const currentSequence = sequence;
      sequence += 1;

      const candidate = {
        ...rest,
        schemaVersion: CANONICAL_SCHEMA_VERSION,
        eventId: context.ids.newEventId({
          invocationId: identity.invocationId,
          sequence: currentSequence,
          eventType: rest.type,
          ...(idDiscriminator === undefined ? {} : { discriminator: idDiscriminator }),
        }),
        invocationId: identity.invocationId,
        sessionId: identity.sessionId,
        sequence: currentSequence,
        occurredAt: occurredAt ?? context.clock.now(),
        provenance: identity.provenance,
        workspace: identity.workspace,
        ...(subagentId === undefined ? {} : { subagentId }),
        extensions: sanitized.extensions,
      };

      const parsed = canonicalEventSchema.safeParse(candidate);
      if (!parsed.success) {
        throw OtelHookError.of({
          code: "schema-validation-failed",
          phase: "parsing",
          detail: `event ${rest.type} rejected: ${parsed.error.issues
            .map((issue) => `${issue.path.join(".") || "<root>"} ${issue.message}`)
            .join("; ")}`.slice(0, 480),
          details: { "event.type": rest.type, "event.sequence": currentSequence },
        });
      }
      built.push(parsed.data);
      if (targetHint !== undefined && isTargetedEvent(parsed.data)) {
        const hint = targetHintSchema.safeParse(targetHint);
        if (hint.success) {
          hints.set(parsed.data.eventId, hint.data);
        }
      }
      if (
        requestTools !== undefined &&
        (parsed.data.type === "generation.start" || parsed.data.type === "generation.end")
      ) {
        const kept = requestTools
          .slice(0, MAX_REQUEST_TOOL_HINTS)
          .flatMap((tool) => {
            const checked = requestToolHintSchema.safeParse(tool);
            return checked.success && checked.data.hint.source === "tool-path" ? [checked.data] : [];
          });
        if (kept.length > 0) {
          requestHints.set(parsed.data.eventId, kept);
        }
      }
      return parsed.data;
    },
    events: (): readonly CanonicalEvent[] => [...built],
    nextSequence: (): number => sequence,
    droppedExtensionKeys: (): readonly string[] => [...dropped],
    targetHints: (): ReadonlyMap<EventId, TargetHint> => new Map(hints),
    requestToolHints: (): ReadonlyMap<EventId, readonly RequestToolHint[]> => new Map(requestHints),
  };
};
