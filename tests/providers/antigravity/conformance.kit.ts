import { ANTIGRAVITY_HOOK_EVENT_NAMES } from "../../../src/providers/antigravity/payload.js";
import { defineConformanceKit, loadJsonSamples } from "../conformance/kit.js";

const SECRET = "antigravity-input-secret-do-not-export";

export const antigravityConformanceKit = defineConformanceKit({
  providerId: "antigravity",
  hookEventNames: ANTIGRAVITY_HOOK_EVENT_NAMES,
  alwaysIdentified: ["PreInvocation", "PostInvocation", "PreToolUse", "PostToolUse"],
  samples: () =>
    loadJsonSamples("tests/fixtures/antigravity", { exclude: (name) => name === "malformed.json" }),
  privacyProbe: {
    // An *end* edge, for the same reason as the gemini-cli probe.
    payload: (sessionId) => ({
      hookEventName: "PostToolUse",
      conversationId: sessionId,
      workspacePaths: ["/workspace/fixture-repo"],
      stepIdx: 3,
      invocationNum: 1,
      toolName: "run_command",
      toolResponse: { stdout: SECRET },
    }),
    expectedStdout: "",
    secret: SECRET,
  },
});
