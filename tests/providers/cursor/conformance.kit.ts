import { CURSOR_HOOK_EVENT_NAMES } from "../../../src/providers/cursor/payload.js";
import * as payloads from "../../fixtures/cursor/payloads.js";
import { defineConformanceKit, loadContractSamples, type ConformanceSample } from "../conformance/kit.js";

const SECRET = "cursor-prompt-secret-do-not-export";

/** The hand-built builder for every modelled event, called with no overrides. */
const builtSamples = (): readonly ConformanceSample[] =>
  Object.entries(payloads)
    .filter(([name, value]) => typeof value === "function" && name.endsWith("Payload"))
    .filter(([name]) => !/^(unknownProvider|workspaceOpen|malformed|sessionless|secretBearing)/.test(name))
    .map(([name, build]) => ({
      name: `tests/fixtures/cursor#${name}`,
      payload: (build as () => unknown)(),
    }));

export const cursorConformanceKit = defineConformanceKit({
  providerId: "cursor",
  hookEventNames: CURSOR_HOOK_EVENT_NAMES,
  alwaysIdentified: [
    "sessionStart",
    "sessionEnd",
    "beforeSubmitPrompt",
    "stop",
    "preToolUse",
    "postToolUse",
    "postToolUseFailure",
  ],
  samples: () => [...loadContractSamples("cursor"), ...builtSamples()],
  privacyProbe: {
    payload: (sessionId) => ({
      hook_event_name: "beforeSubmitPrompt",
      conversation_id: sessionId,
      generation_id: "gen-e2e-1",
      session_id: sessionId,
      model: "cursor-model",
      cursor_version: "2026.07.17-e2e",
      workspace_roots: ["/workspace/fixture-repo"],
      prompt: SECRET,
      user_email: "cursor-e2e@example.invalid",
      transcript_path: null,
    }),
    // beforeSubmitPrompt is the one Cursor decision event keyed `continue` rather
    // than `permission`, so the adapter must answer with exactly that.
    expectedStdout: '{"continue":true}',
    secret: SECRET,
  },
});
