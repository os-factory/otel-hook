import { CLAUDE_HOOK_EVENT_NAMES } from "../../../src/providers/claude/schema.js";
import * as payloads from "../../fixtures/claude/payloads.js";
import {
  defineConformanceKit,
  loadContractSamples,
  type ConformanceSample,
} from "../conformance/kit.js";

const SECRET = "claude-prompt-secret-do-not-export";

/** Hand-built payloads: every exported object that is one hook callback. */
const builtSamples = (): readonly ConformanceSample[] =>
  Object.entries(payloads)
    .filter(([, value]) => typeof value === "object" && value !== null && !Array.isArray(value))
    .filter(([, value]) => "hook_event_name" in (value as Record<string, unknown>))
    .filter(([name]) => !name.startsWith("malformed"))
    .map(([name, payload]) => ({ name: `tests/fixtures/claude#${name}`, payload }));

export const claudeCodeConformanceKit = defineConformanceKit({
  providerId: "claude-code",
  hookEventNames: CLAUDE_HOOK_EVENT_NAMES,
  alwaysIdentified: [],
  samples: () => [
    // The transcript tail is a transcript excerpt, not a hook callback.
    ...loadContractSamples("claude-code", { exclude: (name) => name.startsWith("transcript-") || name.startsWith("subagent-transcript-") }),
    ...builtSamples(),
  ],
  // Codex mirrors Claude Code's hook protocol, and the Gemini CLI shares its
  // session-edge field names (`SessionStart`/`SessionEnd` with `session_id`), so
  // without `--provider` those payloads are ambiguous or read as gemini-cli.
  sharesProtocolWith: ["codex", "gemini-cli"],
  privacyProbe: {
    payload: (sessionId) => ({
      hook_event_name: "UserPromptSubmit",
      session_id: sessionId,
      transcript_path: "/workspace/fixture-repo/.claude/transcript.jsonl",
      cwd: "/workspace/fixture-repo",
      prompt: SECRET,
    }),
    expectedStdout: "",
    secret: SECRET,
  },
});
