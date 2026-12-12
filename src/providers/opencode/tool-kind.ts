import type { ToolKind } from "../../model/index.js";

/**
 * Best-effort classification of OpenCode's built-in tool ids (V1 1.19.6 and
 * V2 2.5.1 `packages/*\/src/tool/`). `task` is V1's subagent tool and `subagent`
 * is V2's. Anything else — MCP and plugin tools included — maps to `unknown`
 * rather than a guess.
 */
const BUILT_IN_TOOL_KIND: Readonly<Record<string, ToolKind>> = Object.freeze({
  bash: "execute",
  read: "read",
  list: "read",
  glob: "search",
  grep: "search",
  codesearch: "search",
  edit: "write",
  write: "write",
  patch: "write",
  apply_patch: "write",
  multiedit: "write",
  webfetch: "network",
  websearch: "network",
  task: "delegate",
  subagent: "delegate",
  todowrite: "other",
  todoread: "other",
  skill: "other",
  question: "other",
});

export const inferOpencodeToolKind = (toolName: string): ToolKind =>
  Object.prototype.hasOwnProperty.call(BUILT_IN_TOOL_KIND, toolName)
    ? (BUILT_IN_TOOL_KIND[toolName] ?? "unknown")
    : "unknown";
