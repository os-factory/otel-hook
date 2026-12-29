import type { ClaudeUsage, ClaudeUsageRequest } from "./schema.js";
import { cacheCreation1hOf } from "./usage.js";

/**
 * One path-bearing tool call of a model request, read from the transcript.
 * **A local path**, in-process only: the core resolves it (ADR 0008) and drops it.
 */
export type ClaudeRequestTool = {
  /** Whether the tool changes the file it names (Write, Edit, MultiEdit, NotebookEdit). */
  readonly write: boolean;
  readonly path: string;
  /** The record's `cwd`, which a relative path resolves against. */
  readonly baseDirectory?: string;
};

/**
 * One model request (one API call) of a Claude Code turn, as read from its
 * transcript (issue #82): its own usage and when it ran.
 *
 * This is the shape the hook runtime attaches to a `Stop` / `StopFailure` /
 * `SubagentStop` payload as `usage_requests`, and the adapter turns each into a
 * generation of its own.
 */
export type ClaudeTranscriptRequest = {
  /** `message.id` (else `requestId`): the same for every record of one request. */
  readonly id?: string;
  /** `message.model` of the request's last record. */
  readonly model?: string;
  /** The request's usage, from its last record. */
  readonly usage: ClaudeUsage;
  /**
   * When the request was sent, as close as the transcript can say: the
   * timestamp of the thread record written just before the request's first
   * record (the prompt, a tool result, the previous response), else the first
   * record's own. Epoch milliseconds; absent when no record had a timestamp.
   */
  readonly startedAtMillis?: number;
  /** Timestamp of the request's last record: when its response was complete. */
  readonly endedAtMillis?: number;
  /** The request's path-bearing tool calls, in order. */
  readonly tools?: readonly ClaudeRequestTool[];
};

const cacheCreationOf = (usage: ClaudeUsage): number =>
  usage.cache_creation_input_tokens ??
  (usage.cache_creation === undefined
    ? 0
    : (usage.cache_creation.ephemeral_5m_input_tokens ?? 0) +
      (usage.cache_creation.ephemeral_1h_input_tokens ?? 0));

/**
 * Sum per-request usage into one total.
 *
 * Preserve the 1-hour subset only if every cache write can be priced.
 * A missing split on a request with no writes cannot affect that sum.
 */
export const sumClaudeUsage = (usages: readonly ClaudeUsage[]): ClaudeUsage => {
  let input = 0;
  let output = 0;
  let cacheRead = 0;
  let cacheCreation = 0;
  let oneHour = 0;
  let complete = true;
  let reported = false;
  for (const usage of usages) {
    input += usage.input_tokens;
    output += usage.output_tokens;
    cacheRead += usage.cache_read_input_tokens ?? 0;
    const writes = cacheCreationOf(usage);
    cacheCreation += writes;
    const hourly = cacheCreation1hOf(usage, writes);
    if (hourly !== undefined) {
      oneHour += hourly;
      reported = true;
    } else if (writes > 0) {
      complete = false;
    }
  }
  return {
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: cacheRead,
    cache_creation_input_tokens: cacheCreation,
    ...(complete && reported
      ? { cache_creation: { ephemeral_5m_input_tokens: cacheCreation - oneHour, ephemeral_1h_input_tokens: oneHour } }
      : {}),
  };
};

/** The payload's snake_case form of a request, as the Claude schema accepts it. */
export const toUsageRequestPayload = (
  request: ClaudeTranscriptRequest,
): ClaudeUsageRequest => ({
  ...(request.id === undefined ? {} : { id: request.id }),
  ...(request.model === undefined ? {} : { model: request.model }),
  usage: request.usage,
  ...(request.startedAtMillis === undefined
    ? {}
    : { started_at: request.startedAtMillis }),
  ...(request.endedAtMillis === undefined
    ? {}
    : { ended_at: request.endedAtMillis }),
  ...(request.tools === undefined || request.tools.length === 0
    ? {}
    : {
        tool_targets: request.tools.map((tool) => ({
          write: tool.write,
          path: tool.path,
          ...(tool.baseDirectory === undefined ? {} : { cwd: tool.baseDirectory }),
        })),
      }),
});

/** Most tool targets a merged run keeps: the request hint bound. */
const MAX_MERGED_TOOL_TARGETS = 64;

const mergeRun = (run: readonly ClaudeUsageRequest[]): ClaudeUsageRequest => {
  const first = run[0];
  const last = run[run.length - 1];
  if (first === undefined || last === undefined) {
    throw new Error("unreachable: an empty run of requests");
  }
  if (run.length === 1) {
    return first;
  }
  const models = new Set(run.map((request) => request.model));
  const starts = run.flatMap((request) =>
    request.started_at === undefined ? [] : [request.started_at],
  );
  const tools = run.flatMap((request) => request.tool_targets ?? []);
  const ends = run.flatMap((request) =>
    request.ended_at === undefined ? [] : [request.ended_at],
  );
  return {
    // Derived from the ids it merged, so the same run always gets the same id.
    id: `${first.id ?? "?"}..${last.id ?? "?"}#${String(run.length)}`,
    // One model when the run had one; otherwise the last request's, which is
    // also what the turn reports as its response model.
    ...(models.size === 1 && first.model !== undefined
      ? { model: first.model }
      : last.model === undefined
        ? {}
        : { model: last.model }),
    usage: sumClaudeUsage(run.map((request) => request.usage)),
    ...(starts.length === 0 ? {} : { started_at: Math.min(...starts) }),
    ...(ends.length === 0 ? {} : { ended_at: Math.max(...ends) }),
    ...(tools.length === 0 ? {} : { tool_targets: tools.slice(0, MAX_MERGED_TOOL_TARGETS) }),
  };
};

/**
 * At most `max` requests, in order: when there are more, consecutive requests
 * are merged into runs of equal length, each summing its tokens and spanning
 * from its first request's start to its last one's end.
 *
 * A turn longer than the bound keeps every token and loses only resolution:
 * each merged generation still sits in the stretch of time its requests ran in.
 */
export const coalesceUsageRequests = (
  requests: readonly ClaudeUsageRequest[],
  max: number,
): readonly ClaudeUsageRequest[] => {
  const bound = Math.max(1, Math.floor(max));
  if (requests.length <= bound) {
    return requests;
  }
  const size = Math.ceil(requests.length / bound);
  const merged: ClaudeUsageRequest[] = [];
  for (let index = 0; index < requests.length; index += size) {
    merged.push(mergeRun(requests.slice(index, index + size)));
  }
  return merged;
};
