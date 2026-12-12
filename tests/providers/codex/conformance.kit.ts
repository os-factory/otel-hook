import { CODEX_HOOK_EVENT_NAMES } from "../../../src/providers/codex/payload.js";
import { defineConformanceKit, loadContractSamples, loadJsonSamples } from "../conformance/kit.js";

const SECRET = "codex-prompt-secret-do-not-export";

export const codexConformanceKit = defineConformanceKit({
  providerId: "codex",
  hookEventNames: CODEX_HOOK_EVENT_NAMES,
  alwaysIdentified: [],
  samples: () => [
    // Rollout files are session logs read for usage, not hook payloads.
    ...loadContractSamples("codex", { exclude: (name) => name.startsWith("rollout-") }),
    ...loadJsonSamples("tests/fixtures/codex/hooks", {
      exclude: (name) => name.startsWith("malformed-") || name.startsWith("unrelated-"),
    }),
  ],
  // Codex mirrors Claude Code's hook protocol, and the Gemini CLI shares its
  // session-edge field names, so without `--provider` those payloads are ambiguous.
  sharesProtocolWith: ["claude-code", "gemini-cli"],
  privacyProbe: {
    payload: (sessionId) => ({
      hook_event_name: "UserPromptSubmit",
      session_id: sessionId,
      cwd: "/workspace/fixture-repo",
      turn_id: "turn-e2e-1",
      prompt: SECRET,
      occurred_at: 1_700_000_001_000,
    }),
    expectedStdout: "",
    secret: SECRET,
  },
});
