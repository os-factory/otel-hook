import { GEMINI_HOOK_EVENT_NAMES } from "../../../src/providers/gemini/schema.js";
import { defineConformanceKit, loadJsonSamples } from "../conformance/kit.js";

const SECRET = "gemini-prompt-secret-do-not-export";

export const geminiCliConformanceKit = defineConformanceKit({
  providerId: "gemini-cli",
  hookEventNames: GEMINI_HOOK_EVENT_NAMES,
  alwaysIdentified: [],
  samples: () =>
    loadJsonSamples("tests/fixtures/gemini", { exclude: (name) => name.startsWith("malformed") }),
  privacyProbe: {
    // An *end* edge: a lone `*.start` is not exported, so it would leave the CLI
    // end-to-end assertion no bytes on the wire to check.
    payload: (sessionId) => ({
      session_id: sessionId,
      hook_event_name: "AfterTool",
      cwd: "/workspace/fixture-repo",
      timestamp: "2026-07-25T10:00:06.000Z",
      tool_name: "read_file",
      tool_input: { path: SECRET },
      tool_response: { llmContent: SECRET },
    }),
    expectedStdout: "",
    secret: SECRET,
  },
});
