import { DELIVERY_COMPONENT_PATTERN, type ProviderDeliveryClaim, type ProviderIdentityInput } from "../adapter.js";
import { opencodeHookPayloadSchema } from "./payload.js";

/**
 * Which bridge envelopes carry an identifier that survives a redelivery.
 *
 * Every id used here is assigned by OpenCode, not by the bridge, so a
 * re-sent envelope repeats it and a genuinely new fact gets a new one:
 *
 * - tool edges: `callID` (V1 `ToolPart.callID`, V2 `Tool.CallID`), one per call;
 *   the event name separates its start from its end;
 * - `generation.ended`: `messageID`, the assistant message one model request
 *   produced. The bridge forwards each message once (V1 dedupes the repeated
 *   `message.updated` on `id`; V2 `session.step.ended` fires once per step);
 * - `session.created`: the session id itself — a session is created once;
 * - `prompt.submitted`: the user `messageID`, when the host supplied one.
 *
 * Ids that are not identifier-shaped are declined rather than trusted.
 */
export const opencodeDeliveryIdentity = (input: ProviderIdentityInput): ProviderDeliveryClaim | undefined => {
  const parsed = opencodeHookPayloadSchema.safeParse(input.payload);
  if (!parsed.success) {
    return undefined;
  }
  const payload = parsed.data;
  const claim = (component: string | undefined, evidence: string): ProviderDeliveryClaim | undefined =>
    component === undefined || !DELIVERY_COMPONENT_PATTERN.test(component)
      ? undefined
      : { sessionId: payload.sessionID, sourceEventName: payload.event, components: [component], evidence: [evidence] };

  switch (payload.event) {
    case "tool.started":
    case "tool.ended":
      return claim(payload.callID, "payload.callID names one OpenCode tool call");
    case "generation.ended":
      return claim(payload.messageID, "payload.messageID names the assistant message of one model request");
    case "session.created":
      return claim(payload.sessionID, "a session is created once, so payload.sessionID names the event");
    case "prompt.submitted":
      return claim(payload.messageID, "payload.messageID names one submitted user message");
    case "compaction.ended":
      return undefined;
  }
};

/** Why the remaining envelopes carry no delivery identity. */
export const OPENCODE_DELIVERY_GAPS: Readonly<Record<string, string>> = Object.freeze({
  "prompt.submitted":
    "the V1 chat.message hook makes messageID optional, so a prompt without one cannot be told apart from its redelivery",
  "compaction.ended":
    "neither V1 session.compacted nor V2 session.compaction.ended carries a per-compaction id, only the session id",
});
