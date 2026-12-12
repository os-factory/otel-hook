/**
 * Why no GitHub Copilot callback carries a replay-stable identity.
 *
 * The hooks reference documents no per-callback id in any camelCase payload —
 * not even a tool-call id — so the adapter declares `deliveryIdentifier: "none"`
 * and every event explains its gap here, naming what would close it.
 */
const NO_ID = "the camelCase payload carries only sessionId and a millisecond timestamp, no per-callback id";

export const GITHUB_COPILOT_DELIVERY_GAPS: Readonly<Record<string, string>> = Object.freeze({
  sessionStart: `${NO_ID}; source=resume fires again for the same sessionId`,
  sessionEnd: NO_ID,
  userPromptSubmitted: `${NO_ID}; a prompt id would close this gap`,
  userPromptTransformed: NO_ID,
  preToolUse: `${NO_ID}; a tool-call id (Claude's tool_use_id) would close this gap`,
  postToolUse: `${NO_ID}; a tool-call id would close this gap`,
  postToolUseFailure: `${NO_ID}; a tool-call id would close this gap`,
  agentStop: NO_ID,
  subagentStart: `${NO_ID}; subagentStart does not even carry the agentId subagentStop has`,
  subagentStop: NO_ID,
  errorOccurred: NO_ID,
  preCompact: NO_ID,
  permissionRequest: NO_ID,
  notification: NO_ID,
});
