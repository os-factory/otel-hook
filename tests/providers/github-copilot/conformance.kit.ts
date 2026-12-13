import { GITHUB_COPILOT_HOOK_EVENT_NAMES } from "../../../src/providers/github-copilot/payload.js";
import { defineConformanceKit, loadContractSamples, type ConformanceSample } from "../conformance/kit.js";

const SECRET = "github-copilot-tool-output-secret-do-not-export";

/**
 * Copilot's camelCase payloads do not name their event, so each contract fixture
 * is named `<event>--<case>.json` and the prefix is the `--event` the
 * registration would pass.
 */
const samples = (): readonly ConformanceSample[] =>
  loadContractSamples("github-copilot").map((sample) => {
    const file = sample.name.slice(sample.name.lastIndexOf("/") + 1);
    return { ...sample, eventHint: file.slice(0, file.indexOf("--")) };
  });

export const githubCopilotConformanceKit = defineConformanceKit({
  providerId: "github-copilot",
  hookEventNames: GITHUB_COPILOT_HOOK_EVENT_NAMES,
  alwaysIdentified: [],
  samples,
  uncoveredEvents: {
    permissionRequest: "the hooks reference names this CLI event but documents no input payload for it",
  },
  privacyProbe: {
    eventHint: "postToolUse",
    payload: (sessionId) => ({
      sessionId,
      timestamp: 1_765_000_003_000,
      cwd: "/workspace/fixture-repo",
      toolName: "bash",
      toolArgs: { command: SECRET },
      toolResult: { resultType: "success", textResultForLlm: SECRET },
    }),
    expectedStdout: "",
    secret: SECRET,
  },
});
