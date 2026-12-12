/**
 * Maturity of the OpenCode provider adapter.
 *
 * `experimental`: the envelope mapping is derived from OpenCode's source at
 * v1.19.6 and v2.5.1 (docs/providers/opencode.md), but no live OpenCode session
 * has yet been run through the bridge.
 */
export const OPENCODE_PROVIDER_MATURITY = "experimental" as const;

export const OPENCODE_PROMOTION_GATES: readonly string[] = Object.freeze([
  "run the bridge in a live OpenCode V1 (>=1.18.29) and V2 session and replay the captured envelopes with zero validation/privacy diagnostics",
  "confirm the V2 session prompt hook's PromptInput.Prompt shape, which the bridge reads text from best-effort",
  "confirm whether V2 ctx.event.subscribe() is scoped to the plugin's location or server-wide (affects which directory a session is attributed to)",
  "decide whether child sessions (parentID) should become subagent.start/subagent.end instead of their own session.start",
  "confirm V1 tool failures reach the bridge only through message.part.updated (tool.execute.after fires on success only)",
]);
