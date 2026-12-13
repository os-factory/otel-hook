import { z } from "zod";

/**
 * The OpenCode bridge envelope, version 1.
 *
 * OpenCode has no command hooks — neither the V1 line (1.19.x) nor V2 (2.x)
 * runs a process with JSON on stdin. Its only extension point is an in-process
 * JS plugin, and the two lines have incompatible plugin APIs. So this adapter
 * does not parse an OpenCode payload: it parses the envelope written by the
 * bridge plugin this package ships (`integrations/opencode/otel-hook-bridge.js`),
 * which runs inside OpenCode, normalizes both plugin APIs, and pipes one
 * envelope per fact to `otel-hook run --provider opencode`.
 *
 * Every field below is copied by the bridge from an OpenCode type named in
 * docs/providers/opencode.md, with the release tag it was read at. The envelope
 * itself is this repository's contract: `bridge` + `bridgeVersion` make it
 * unambiguous against every other provider's payload, and a breaking change
 * bumps `bridgeVersion` rather than reinterpreting a field.
 */
export const OPENCODE_BRIDGE_ID = "otel-hook/opencode" as const;
export const OPENCODE_BRIDGE_VERSION = 1 as const;

export const OPENCODE_HOOK_EVENT_NAMES = [
  "session.created",
  "prompt.submitted",
  "tool.started",
  "tool.ended",
  "generation.ended",
  "compaction.ended",
] as const;
export type OpencodeHookEventName = (typeof OPENCODE_HOOK_EVENT_NAMES)[number];

/**
 * Recognizes a malformed-but-clearly-bridge envelope so detection can answer
 * `weak` (with a reason) instead of `none`. Unknown keys pass through.
 */
export const opencodeWeakShapeSchema = z
  .object({ bridge: z.literal(OPENCODE_BRIDGE_ID), event: z.enum(OPENCODE_HOOK_EVENT_NAMES) })
  .passthrough();

const modelRefSchema = z.object({
  /** OpenCode `Model.Ref.id` (V2) / `AssistantMessage.modelID` (V1). */
  id: z.string().min(1),
  /** OpenCode `Model.Ref.providerID` / `AssistantMessage.providerID`: the model vendor. */
  providerID: z.string().min(1).optional(),
});

/**
 * OpenCode `TokenUsage.Info` (V2) / `AssistantMessage.tokens` (V1). In both
 * lines `input` excludes cache reads and writes, and `output` excludes
 * reasoning — see `./usage.ts`.
 */
export const opencodeTokensSchema = z.object({
  input: z.number().int().min(0),
  output: z.number().int().min(0),
  reasoning: z.number().int().min(0),
  cache: z.object({ read: z.number().int().min(0), write: z.number().int().min(0) }),
});
export type OpencodeTokens = z.infer<typeof opencodeTokensSchema>;

const commonFields = {
  bridge: z.literal(OPENCODE_BRIDGE_ID),
  bridgeVersion: z.literal(OPENCODE_BRIDGE_VERSION),
  sessionID: z.string().min(1),
  /** Epoch millis of the fact: the OpenCode event's own time when it has one. */
  occurredAt: z.number().int().min(0),
  /** Never disclosed: a real filesystem path. Hashed into a workspace identity. */
  directory: z.string().min(1).optional(),
  opencode: z
    .object({
      line: z.enum(["v1", "v2"]),
      version: z.string().min(1).max(64).optional(),
    })
    .optional(),
};

export const opencodeSessionCreatedSchema = z.object({
  event: z.literal("session.created"),
  ...commonFields,
  /** Set for a child session, e.g. one the `task` (V1) / `subagent` (V2) tool created. */
  parentID: z.string().min(1).optional(),
  agent: z.string().min(1).optional(),
  model: modelRefSchema.optional(),
});

export const opencodePromptSubmittedSchema = z.object({
  event: z.literal("prompt.submitted"),
  ...commonFields,
  messageID: z.string().min(1).optional(),
  /** Prompt text. Content: described by the privacy service, never exported verbatim by default. */
  text: z.string().optional(),
});

export const opencodeToolStartedSchema = z.object({
  event: z.literal("tool.started"),
  ...commonFields,
  callID: z.string().min(1),
  tool: z.string().min(1),
  /** Tool arguments. Content. */
  input: z.unknown().optional(),
});

export const opencodeToolEndedSchema = z.object({
  event: z.literal("tool.ended"),
  ...commonFields,
  callID: z.string().min(1),
  tool: z.string().min(1),
  status: z.enum(["completed", "error"]),
  /** Tool output. Content. */
  output: z.unknown().optional(),
  /** Error message. Content. */
  error: z.string().optional(),
});

export const opencodeGenerationEndedSchema = z.object({
  event: z.literal("generation.ended"),
  ...commonFields,
  /** The assistant message one model request produced. */
  messageID: z.string().min(1),
  model: modelRefSchema.optional(),
  /** OpenCode `FinishReason` (V2) / `AssistantMessage.finish` (V1). */
  finish: z.string().min(1).max(64).optional(),
  /** Present when the step failed: OpenCode's error type name, never its message. */
  errorType: z.string().min(1).max(128).optional(),
  /** USD, as OpenCode computed it. */
  cost: z.number().min(0).finite().optional(),
  tokens: opencodeTokensSchema.optional(),
});

export const opencodeCompactionEndedSchema = z.object({
  event: z.literal("compaction.ended"),
  ...commonFields,
  reason: z.enum(["auto", "manual", "unknown"]),
});

export const opencodeHookPayloadSchema = z.discriminatedUnion("event", [
  opencodeSessionCreatedSchema,
  opencodePromptSubmittedSchema,
  opencodeToolStartedSchema,
  opencodeToolEndedSchema,
  opencodeGenerationEndedSchema,
  opencodeCompactionEndedSchema,
]);
export type OpencodeHookPayload = z.infer<typeof opencodeHookPayloadSchema>;
