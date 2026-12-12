import { OPENCODE_HOOK_EVENT_NAMES } from "../../../src/providers/opencode/payload.js";
import { defineConformanceKit, loadContractSamples } from "../conformance/kit.js";

const SECRET = "opencode-tool-output-secret-do-not-export";

export const opencodeConformanceKit = defineConformanceKit({
  providerId: "opencode",
  hookEventNames: OPENCODE_HOOK_EVENT_NAMES,
  // `generation.ended` and the tool edges require their OpenCode-assigned id;
  // `session.created` is keyed on the session it creates.
  alwaysIdentified: ["session.created", "tool.started", "tool.ended", "generation.ended"],
  samples: () => loadContractSamples("opencode"),
  privacyProbe: {
    payload: (sessionId) => ({
      bridge: "otel-hook/opencode",
      bridgeVersion: 1,
      event: "tool.ended",
      sessionID: sessionId,
      occurredAt: 1_765_000_000_000,
      directory: "/workspace/fixture-repo",
      opencode: { line: "v2", version: "2.5.1" },
      callID: "call_probe_0001",
      tool: "bash",
      status: "completed",
      output: { stdout: SECRET },
    }),
    expectedStdout: "",
    secret: SECRET,
  },
});
