import { ANTIGRAVITY_HOOK_EVENT_NAMES } from "../../../src/providers/antigravity/payload.js";
import { defineConformanceKit, loadContractSamples } from "../conformance/kit.js";

const SECRET = "antigravity-input-secret-do-not-export";

export const antigravityConformanceKit = defineConformanceKit({
  providerId: "antigravity",
  hookEventNames: ANTIGRAVITY_HOOK_EVENT_NAMES,
  alwaysIdentified: ["Stop"],
  samples: () => loadContractSamples("antigravity", { exclude: (name) => name.startsWith("malformed") }),
  uncoveredEvents: {
    PreToolUse:
      "stdin does not distinguish PreToolUse from a PostToolUse that omits error, so no sample can be " +
      "attributed to PreToolUse (src/providers/antigravity/registration.ts)",
    PreInvocation:
      "stdin does not distinguish PreInvocation from PostInvocation (an open promotion gate in " +
      "src/providers/antigravity/maturity.ts), so invocation payloads carry no source event name",
    PostInvocation: "as PreInvocation: the two invocation edges share one stdin shape",
  },
  privacyProbe: {
    // PostToolUse is the end edge stdin can name: `error` is absent from
    // PreToolUse, so a lone tool payload without it is not this event.
    payload: (sessionId) => ({
      conversationId: sessionId,
      workspacePaths: ["/workspace/fixture-repo"],
      transcriptPath: "/workspace/fixture-repo/transcript.jsonl",
      artifactDirectoryPath: "/workspace/fixture-repo/artifacts",
      modelName: "example-model",
      stepIdx: 3,
      error: "exit status 1",
      toolCall: {
        name: "run_command",
        args: { CommandLine: SECRET, Cwd: "/workspace/fixture-repo" },
      },
    }),
    expectedStdout: "{}",
    secret: SECRET,
  },
});
