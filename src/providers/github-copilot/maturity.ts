/**
 * Maturity of the GitHub Copilot provider adapter.
 *
 * `experimental`: the camelCase contract is taken from GitHub's published hooks
 * reference (checked against VS Code 1.150.0), but no live Copilot session has
 * been captured and replayed.
 */
export const GITHUB_COPILOT_PROVIDER_MATURITY = "experimental" as const;

export const GITHUB_COPILOT_PROMOTION_GATES: readonly string[] = Object.freeze([
  "replay captured camelCase payloads from VS Code, Copilot CLI, and the cloud agent with zero validation/privacy diagnostics",
  "confirm whether toolArgs arrives as an object or a JSON string (the reference types it unknown)",
  "confirm a tool-call id exists or is absent; tool start/end are paired on a digest of tool name and arguments until then",
  "decide whether agentStop, subagentStart/subagentStop, and errorOccurred can map to canonical events without inventing a model or a subagent id",
  "find a way to observe model and token usage (hooks carry neither; native Copilot OTel does)",
]);
