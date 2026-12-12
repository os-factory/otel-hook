/**
 * Curated public entry point for the provider adapters this package ships.
 *
 * Each provider's own barrel (`./claude/index.js`, ...) additionally exports its
 * payload schemas and internal helpers, which are that adapter's private
 * interpretation of a third-party protocol and change whenever the protocol
 * does. Only the stable surface is re-exported here: the adapter factory, the
 * provider id, the declared capabilities, and the hook event names a host needs
 * to register the hook. Nothing in this module can collide across providers,
 * which is why it is hand-listed rather than a set of `export *` lines.
 */
export {
  createClaudeCodeAdapter,
  type ClaudeCodeAdapterOptions,
} from "./claude/adapter.js";
export { CLAUDE_CODE_CAPABILITIES } from "./claude/capabilities.js";
export { CLAUDE_CODE_PROVIDER_ID } from "./claude/detect.js";
export { CLAUDE_HOOK_EVENT_NAMES, type ClaudeHookEventName } from "./claude/schema.js";
// The harness half of the Claude Code usage contract: a wrapper calls these to
// attach `{ model, usage }` to a `Stop` payload, or a host runs the enricher
// (`providers.claudeCode.readTranscriptUsage`). The adapter never does (ADR 0003).
export {
  attachClaudeTranscriptTurn,
  createClaudeTranscriptUsageEnricher,
  readClaudeTranscriptRange,
  readClaudeTranscriptTurn,
  CLAUDE_TRANSCRIPT_USAGE_ENRICHER_ID,
  DEFAULT_CLAUDE_TRANSCRIPT_RANGE_BYTES,
  DEFAULT_CLAUDE_TRANSCRIPT_RANGE_TIMEOUT_MILLIS,
  DEFAULT_CLAUDE_TRANSCRIPT_TAIL_BYTES,
  DEFAULT_CLAUDE_TRANSCRIPT_TIMEOUT_MILLIS,
  type ClaudeTranscriptRange,
  type ClaudeTranscriptTurn,
  type ClaudeTranscriptUsageEnricherOptions,
  type ReadClaudeTranscriptRangeOptions,
  type ReadClaudeTranscriptTurnOptions,
} from "./claude/transcript.js";

export {
  createCursorAdapter,
  CURSOR_ADAPTER_VERSION,
  CURSOR_CAPABILITIES,
  type CursorAdapterOptions,
} from "./cursor/adapter.js";
export {
  CURSOR_PROVIDER_ID,
  CURSOR_DECISION_EVENTS,
  CURSOR_HOOK_EVENT_NAMES,
  CURSOR_UNMODELLED_HOOK_EVENT_NAMES,
  type CursorHookEventName,
} from "./cursor/payload.js";

export { createCodexAdapter, CODEX_CAPABILITIES } from "./codex/adapter.js";
export { CODEX_ADAPTER_VERSION, CODEX_PROVIDER_ID } from "./codex/version.js";
export { CODEX_HOOK_EVENT_NAMES, type CodexHookEventName } from "./codex/payload.js";
// The host half of Codex usage (`providers.codex.readRolloutUsage`): Codex puts
// no counters on hook stdin, so the runtime reads the rollout. Never the adapter.
export {
  createCodexRolloutUsageEnricher,
  readCodexRolloutUsage,
  CODEX_ROLLOUT_USAGE_ENRICHER_ID,
  DEFAULT_CODEX_ROLLOUT_RANGE_BYTES,
  DEFAULT_CODEX_ROLLOUT_SETTLE_MILLIS,
  DEFAULT_CODEX_ROLLOUT_TAIL_BYTES,
  DEFAULT_CODEX_ROLLOUT_TIMEOUT_MILLIS,
  type CodexRolloutSnapshot,
  type CodexRolloutUsageEnricherOptions,
} from "./codex/rollout-usage.js";

export {
  createGeminiCliAdapter,
  DEFAULT_GEMINI_CAPABILITIES,
  GEMINI_ADAPTER_VERSION,
  GEMINI_PROVIDER_ID,
  type GeminiAdapterOptions,
} from "./gemini/adapter.js";
export { GEMINI_HOOK_EVENT_NAMES, type GeminiHookEventName } from "./gemini/schema.js";

export {
  ANTIGRAVITY_CAPABILITIES,
  ANTIGRAVITY_PROVIDER_ID,
  createAntigravityAdapter,
  type AntigravityAdapterOptions,
} from "./antigravity/adapter.js";
export {
  ANTIGRAVITY_HOOK_EVENT_NAMES,
  type AntigravityHookEventName,
} from "./antigravity/payload.js";
export {
  ANTIGRAVITY_PROMOTION_GATES,
  ANTIGRAVITY_PROVIDER_MATURITY,
  type AntigravityProviderMaturity,
} from "./antigravity/maturity.js";

export {
  createOpencodeAdapter,
  OPENCODE_ADAPTER_VERSION,
  OPENCODE_CAPABILITIES,
  OPENCODE_PROVIDER_ID,
  type OpencodeAdapterOptions,
} from "./opencode/adapter.js";
export {
  OPENCODE_BRIDGE_ID,
  OPENCODE_BRIDGE_VERSION,
  OPENCODE_HOOK_EVENT_NAMES,
  type OpencodeHookEventName,
} from "./opencode/payload.js";
export { OPENCODE_PROMOTION_GATES, OPENCODE_PROVIDER_MATURITY } from "./opencode/maturity.js";

export {
  createGithubCopilotAdapter,
  GITHUB_COPILOT_ADAPTER_VERSION,
  GITHUB_COPILOT_CAPABILITIES,
  GITHUB_COPILOT_PROVIDER_ID,
  type GithubCopilotAdapterOptions,
} from "./github-copilot/adapter.js";
export {
  GITHUB_COPILOT_HOOK_EVENT_NAMES,
  GITHUB_COPILOT_REGISTERED_EVENT_NAMES,
  type GithubCopilotHookEventName,
} from "./github-copilot/payload.js";
export {
  GITHUB_COPILOT_PROMOTION_GATES,
  GITHUB_COPILOT_PROVIDER_MATURITY,
} from "./github-copilot/maturity.js";
