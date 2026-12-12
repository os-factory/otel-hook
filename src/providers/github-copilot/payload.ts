import { z } from "zod";

/**
 * GitHub Copilot hook payloads — the camelCase format.
 *
 * One runtime, three hosts: VS Code agent mode (the "Copilot harness", default
 * for new sessions since 1.143), the Copilot CLI, and the Copilot cloud agent
 * share one hook system configured in `.github/hooks/*.json` (`version: 1`).
 * Source: docs.github.com/en/copilot/reference/hooks-reference ("Hook events",
 * "Hook event input payloads"), checked against VS Code 1.150.0; see
 * docs/providers/github-copilot.md.
 *
 * The event-name casing in the hook file selects the payload format. camelCase
 * events get the camelCase payloads modelled here. PascalCase aliases get a
 * Claude-shaped snake_case "VS Code compatible" format, which this adapter
 * deliberately does not model: it is indistinguishable from Claude Code's
 * protocol by field names, so registering it would make attribution a guess.
 *
 * camelCase payloads **do not name their event** (no `hookEventName`). The
 * registration passes it as `otel-hook run --provider github-copilot --event
 * <name>`, and the adapter reads it from `eventHint` — never from field shapes.
 */
export const GITHUB_COPILOT_HOOK_EVENT_NAMES = [
  "sessionStart",
  "sessionEnd",
  "userPromptSubmitted",
  "userPromptTransformed",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "agentStop",
  "subagentStart",
  "subagentStop",
  "errorOccurred",
  "preCompact",
  "permissionRequest",
  "notification",
] as const;
export type GithubCopilotHookEventName = (typeof GITHUB_COPILOT_HOOK_EVENT_NAMES)[number];

/** The events registration installs: the documented set VS Code, the CLI, and the cloud agent all emit. */
export const GITHUB_COPILOT_REGISTERED_EVENT_NAMES: readonly GithubCopilotHookEventName[] = Object.freeze([
  "sessionStart",
  "sessionEnd",
  "userPromptSubmitted",
  "preToolUse",
  "postToolUse",
  "postToolUseFailure",
  "preCompact",
]);

export const githubCopilotEventNameSchema = z.enum(GITHUB_COPILOT_HOOK_EVENT_NAMES);

/**
 * Fields on every camelCase payload. `timestamp` is epoch milliseconds — the
 * numeric type is what separates this format from the snake_case ones, whose
 * `timestamp` is an ISO string.
 */
export const githubCopilotCommonSchema = z.object({
  sessionId: z.string().min(1),
  timestamp: z.number().int().min(0),
  /** Never disclosed: a real filesystem path. Hashed into a workspace identity. */
  cwd: z.string().min(1).optional(),
  /** Present on events fired inside a subagent ("Hooks that fire inside a subagent include extra fields"). */
  agentId: z.string().min(1).optional(),
  agentType: z.string().min(1).optional(),
  parentAgentId: z.string().min(1).optional(),
});

export const githubCopilotSessionStartSchema = githubCopilotCommonSchema.extend({
  source: z.enum(["startup", "resume", "new"]).optional(),
  /** Content. Never exported verbatim by default. */
  initialPrompt: z.string().optional(),
});

export const githubCopilotSessionEndSchema = githubCopilotCommonSchema.extend({
  reason: z.enum(["complete", "error", "abort", "timeout", "user_exit"]).optional(),
});

export const githubCopilotUserPromptSchema = githubCopilotCommonSchema.extend({
  prompt: z.string(),
});

export const githubCopilotPreToolUseSchema = githubCopilotCommonSchema.extend({
  toolName: z.string().min(1),
  /** Typed `unknown` by the reference; the documented test fixture passes an object. */
  toolArgs: z.unknown().optional(),
});

export const githubCopilotPostToolUseSchema = githubCopilotPreToolUseSchema.extend({
  toolResult: z
    .object({
      resultType: z.string().min(1),
      /** Content. */
      textResultForLlm: z.string().optional(),
    })
    .passthrough()
    .optional(),
});

export const githubCopilotPostToolUseFailureSchema = githubCopilotPreToolUseSchema.extend({
  /** Content. */
  error: z.string().optional(),
});

export const githubCopilotPreCompactSchema = githubCopilotCommonSchema.extend({
  trigger: z.enum(["manual", "auto"]).optional(),
});
