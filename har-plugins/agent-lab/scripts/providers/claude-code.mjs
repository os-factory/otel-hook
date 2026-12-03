/**
 * Claude Code driver for the agent live lab.
 *
 * Codex / Gemini drivers should export the same shape: startMock, isolateEnv,
 * agentArgv, settingsRel, otelProviderId.
 *
 * The hook runs the way a real installation runs it: otel-hook reads Claude
 * Code's own transcript at each stop (`--claude-transcript-usage`, i.e.
 * `providers.claudeCode.readTranscriptUsage`), and nothing is attached to the
 * payload. So the session must persist its transcript: no
 * `--no-session-persistence`.
 */

import { startMockServer } from "../mock-anthropic.mjs";

/** A dummy credential: the child only ever talks to the lab's mock. */
const DUMMY_KEY = "sk-ant-lab-mock-do-not-use";

export const claudeCodeProvider = {
  id: "claude-code",
  aliases: ["claude"],
  bin: "claude",
  binEnv: "CLAUDE_BIN",
  otelProviderId: "claude-code",
  agentTool: "claude_code",
  settingsRel: [".claude", "settings.json"],
  scenarioRel: ["scripts", "scenarios", "claude-read-then-ready.json"],
  usageFlag: "--claude-transcript-usage",
  usageContract:
    "Claude Code puts no token counters on hook stdin; otel-hook reads the transcript at each stop (--claude-transcript-usage)",
  startMock: (options) => startMockServer(options),
  /**
   * The child's whole environment, built from nothing: no variable of the
   * caller's reaches it except PATH and locale, so a real ANTHROPIC_API_KEY,
   * ANTHROPIC_AUTH_TOKEN, OAuth token, Bedrock/Vertex switch or proxy in the
   * caller's shell can never route a lab request to a real model.
   */
  isolateEnv: ({ homeDir, configDir, labRoot, mockUrl, hooksJsonl }) => ({
    PATH: process.env.PATH ?? "",
    USER: process.env.USER ?? "lab",
    LANG: process.env.LANG ?? "C.UTF-8",
    TERM: process.env.TERM ?? "dumb",
    TMPDIR: labRoot,
    HOME: homeDir,
    CLAUDE_CONFIG_DIR: configDir,
    ANTHROPIC_BASE_URL: mockUrl,
    ANTHROPIC_API_KEY: DUMMY_KEY,
    ANTHROPIC_AUTH_TOKEN: DUMMY_KEY,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_TELEMETRY: "1",
    DISABLE_ERROR_REPORTING: "1",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_AUTOUPDATER: "1",
    OTEL_HOOK_LAB_HOOKS_JSONL: hooksJsonl,
    NO_PROXY: "*",
    no_proxy: "*",
  }),
  /**
   * @param {object} options
   * @param {string} [options.prompt]    defaults to the scenario's first prompt
   * @param {string} [options.sessionId] `--session-id` for a new session
   * @param {string} [options.resume]    `--resume <session id>` for a later turn
   * @param {boolean} [options.fork]     with `resume`: `--fork-session`
   */
  agentArgv: ({ scenario, settingsFile, debugFile, prompt, sessionId, resume, fork }) => [
    "-p",
    prompt ?? scenario.prompt ?? scenario.sessions?.[0]?.turns?.[0]?.prompt,
    "--output-format",
    "json",
    "--dangerously-skip-permissions",
    "--allowedTools",
    (scenario.allowedTools ?? [scenario.toolName]).join(","),
    "--strict-mcp-config",
    "--setting-sources",
    "project",
    "--settings",
    settingsFile,
    "--model",
    scenario.model,
    "--debug-file",
    debugFile,
    ...(sessionId === undefined ? [] : ["--session-id", sessionId]),
    ...(resume === undefined ? [] : ["--resume", resume]),
    ...(resume !== undefined && fork === true ? ["--fork-session"] : []),
  ],
};
