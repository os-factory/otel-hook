/**
 * Per-request token assertions for the Claude Code lab.
 *
 * The mock's request log is the truth. From it the lab derives, for every stop
 * that reports usage (a turn's `Stop`, a subagent's `SubagentStop`), the request
 * generations otel-hook must export (docs/claude-code-usage-contract.md, finding
 * 8, option 2): one per request, or, past 128 requests in one stop,
 * consecutive requests merged into runs of equal length. Each expected
 * generation has a known `otelhook.generation.id` (derived from the session id
 * and the request's `message.id`, or the merged run's `first..last#n`), so
 * every exported generation is matched to the request(s) it reports, exactly.
 */

import { createDeterministicIdGenerator } from "../../../dist/index.js";

/** `MAX_CLAUDE_REQUEST_GENERATIONS` in src/providers/claude/events.ts. */
export const MAX_REQUEST_GENERATIONS = 128;

/**
 * How far a request generation may sit outside the mock's window for its
 * request (from receiving it to the end of the response).
 *
 * The end is the response's last transcript record, written as the stream
 * ends: it must fall in the window. The start is the thread record written
 * just before the request (a tool result, the previous response, or the
 * prompt), so it may precede the request: for a turn's first request, by the
 * time the `UserPromptSubmit` hooks took. It must not precede what came before
 * the request in its thread (the previous request's end, or the launch of the
 * `claude` process), and must not follow the request's arrival.
 */
export const WINDOW_TOLERANCE_MILLIS = 500;

const ids = createDeterministicIdGenerator();

const USAGE_ATTRIBUTE = /^gen_ai\.usage\./;

const sumUsage = (usages) =>
  usages.reduce(
    (sum, usage) => ({
      input_tokens: sum.input_tokens + usage.input_tokens,
      output_tokens: sum.output_tokens + usage.output_tokens,
      cache_read_input_tokens: sum.cache_read_input_tokens + usage.cache_read_input_tokens,
      cache_creation_input_tokens: sum.cache_creation_input_tokens + usage.cache_creation_input_tokens,
    }),
    {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  );

/** The four counters as otel-hook exports them: input folds cache reads and writes in (finding 2). */
const canonical = (usage) => ({
  input: usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens,
  output: usage.output_tokens,
  cacheRead: usage.cache_read_input_tokens,
  cacheCreation: usage.cache_creation_input_tokens,
});

const fromSpan = (attributes) => ({
  input: attributes["gen_ai.usage.input_tokens"],
  output: attributes["gen_ai.usage.output_tokens"],
  cacheRead: attributes["gen_ai.usage.cache_read.input_tokens"],
  cacheCreation: attributes["gen_ai.usage.cache_creation.input_tokens"],
});

const addCanonical = (a, b) => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheCreation: a.cacheCreation + b.cacheCreation,
});

const ZERO = Object.freeze({
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheCreation: 0,
});

const sameCanonical = (a, b) =>
  a.input === b.input && a.output === b.output && a.cacheRead === b.cacheRead && a.cacheCreation === b.cacheCreation;

const show = (value) => JSON.stringify(value);

const isGeneration = (span) => String(span.name).startsWith("generation");
const hasUsage = (span) => Object.keys(span.attributes ?? {}).some((key) => USAGE_ATTRIBUTE.test(key));

/** Split `requests` the way `coalesceUsageRequests` does (src/providers/claude/requests.ts). */
export const coalesce = (requests, max = MAX_REQUEST_GENERATIONS) => {
  if (requests.length <= max) {
    return requests.map((request) => [request]);
  }
  const size = Math.ceil(requests.length / max);
  const runs = [];
  for (let index = 0; index < requests.length; index += size) {
    runs.push(requests.slice(index, index + size));
  }
  return runs;
};

/** The id otel-hook derives a request generation's id from: `message.id`, or a merged run's. */
const requestIdOf = (run) =>
  run.length === 1 ? run[0].messageId : `${run[0].messageId}..${run[run.length - 1].messageId}#${String(run.length)}`;

/**
 * Which session and which stop each served request belongs to.
 *
 * The session: the only one, or (parallel sessions) the one whose tag the
 * request's first prompt carries. The stop: for the main thread, the turn
 * (`claude -p` process) that was running when the request arrived; for a
 * subagent thread, that subagent's own run.
 */
const stopKeyOf = (request, sessions) => {
  const session = sessions.length === 1 ? sessions[0] : sessions.find((candidate) => candidate.tag === request.session);
  if (session === undefined) {
    return undefined;
  }
  const turn = session.turns.find(
    (candidate) =>
      request.receivedAtMillis >= candidate.startedAtMillis && request.receivedAtMillis <= candidate.endedAtMillis,
  );
  const turnIndex = turn?.index ?? -1;
  // A forked turn (`--resume --fork-session`) runs under a new session id: the
  // one it printed. Every other turn prints the session's own.
  const sessionId = turn?.sessionIdPrinted ?? session.sessionId;
  return {
    session,
    sessionId,
    turnStartedAt: turn?.startedAtMillis,
    key: `${sessionId}|${String(turnIndex)}|${request.thread}`,
    kind: request.thread === "main" ? "turn" : "subagent",
  };
};

/**
 * @param {object} input
 * @param {object} input.scenario
 * @param {object[]} input.served           the mock's log for the agent runs
 * @param {object[]} input.servedAfterReplay requests served while stops were redelivered (must be none)
 * @param {object[]} input.sessions          `{ tag, sessionId, turns: [{ index, startedAtMillis, endedAtMillis, printed, code }] }`
 * @param {object[]} input.spans             spans exported during the agent runs
 * @param {object[]} input.replaySpans       spans exported while stops were redelivered
 * @param {object[]} input.replays           `{ name, code }` per redelivered stop
 * @param {object[]} input.metricPoints
 */
export const assertClaudeTokens = async (input) => {
  const { served, sessions, spans, replaySpans, replays } = input;
  const failures = [];
  const fail = (message) => failures.push(message);

  // 1. The mock served only what the scenario scripted.
  const unscripted = served.filter((request) => !request.scripted);
  for (const request of unscripted) {
    fail(
      `the mock served an unscripted request (thread ${String(request.thread)}, step ${String(request.step)}, model ${request.model})`,
    );
  }
  if (input.servedAfterReplay.length > 0) {
    fail(`redelivering stops made ${String(input.servedAfterReplay.length)} model request(s)`);
  }
  const scripted = served.filter((request) => request.scripted);

  // 2. Expected generations, per stop.
  const stops = new Map();
  for (const request of scripted) {
    const owner = stopKeyOf(request, sessions);
    if (owner === undefined) {
      fail(`request ${request.messageId} belongs to no session of the run`);
      continue;
    }
    const stop = stops.get(owner.key) ?? {
      session: owner.session,
      sessionId: owner.sessionId,
      kind: owner.kind,
      thread: request.thread,
      turnStartedAt: owner.turnStartedAt,
      requests: [],
    };
    stop.requests.push(request);
    stops.set(owner.key, stop);
  }
  const expected = [];
  for (const stop of stops.values()) {
    stop.requests.sort((a, b) => a.index - b.index);
    let previousEnd;
    for (const run of coalesce(stop.requests)) {
      const requestId = requestIdOf(run);
      const startFloor = previousEnd ?? stop.turnStartedAt;
      previousEnd = Math.max(...run.map((request) => request.finishedAtMillis ?? request.receivedAtMillis));
      const models = [...new Set(run.map((request) => request.model))];
      expected.push({
        generationId: ids.newOpaqueId(["claude-request", stop.sessionId, requestId]),
        requestId,
        sessionId: stop.sessionId,
        launcher: stop.session.ws?.launcher,
        kind: stop.kind,
        thread: stop.thread,
        merged: run.length,
        model: models.length === 1 ? models[0] : run[run.length - 1].model,
        usage: canonical(sumUsage(run.map((request) => request.usage))),
        oneHour: run.reduce((sum, request) => sum + request.usage.cache_creation.ephemeral_1h_input_tokens, 0),
        windowStart: Math.min(...run.map((request) => request.receivedAtMillis)),
        windowEnd: Math.max(...run.map((request) => request.finishedAtMillis ?? request.receivedAtMillis)),
        firstByte: Math.min(...run.map((request) => request.firstByteAtMillis ?? request.receivedAtMillis)),
        startFloor,
        messageIds: run.map((request) => request.messageId),
      });
    }
  }

  // 3. Every exported generation is either a request generation the lab
  //    expects, exactly once, or a turn / subagent-run generation without usage.
  const generations = spans.filter(isGeneration);
  const byId = new Map();
  for (const span of generations) {
    const id = span.attributes?.["otelhook.generation.id"];
    const list = byId.get(id) ?? [];
    list.push(span);
    byId.set(id, list);
  }
  const expectedIds = new Set(expected.map((entry) => entry.generationId));
  const requestResults = [];
  let worstStartSkew = 0;
  let worstEndSkew = 0;
  for (const entry of expected) {
    const found = byId.get(entry.generationId) ?? [];
    const label = `request ${entry.requestId} (${entry.kind}${entry.merged > 1 ? `, ${String(entry.merged)} merged` : ""})`;
    if (found.length === 0) {
      fail(`${label}: no generation with otelhook.generation.id ${entry.generationId}`);
      requestResults.push({ ...entry, found: 0 });
      continue;
    }
    if (found.length > 1) {
      fail(`${label}: exported ${String(found.length)} times`);
    }
    const span = found[0];
    const attributes = span.attributes ?? {};
    const actual = fromSpan(attributes);
    if (!sameCanonical(actual, entry.usage)) {
      fail(`${label}: usage ${show(actual)}, the mock served ${show(entry.usage)}`);
    }
    const hourly = attributes["otelhook.usage.cache_creation.ephemeral_1h.input_tokens"];
    if (hourly !== entry.oneHour) {
      fail(`${label}: 1-hour cache writes ${show(hourly)}, the mock served ${show(entry.oneHour)}`);
    }
    for (const key of ["gen_ai.request.model", "gen_ai.response.model"]) {
      if (attributes[key] !== entry.model) {
        fail(`${label}: ${key}=${show(attributes[key])}, the mock answered as ${entry.model}`);
      }
    }
    if (attributes["otelhook.usage.temporality"] !== "delta") {
      fail(`${label}: otelhook.usage.temporality=${show(attributes["otelhook.usage.temporality"])}, expected delta`);
    }
    if (attributes["otelhook.usage.partial"] !== false) {
      fail(`${label}: otelhook.usage.partial=${show(attributes["otelhook.usage.partial"])}, expected false`);
    }
    if (attributes["otelhook.session.id"] !== entry.sessionId) {
      fail(
        `${label}: exported under session ${show(attributes["otelhook.session.id"])}, the request was ${entry.sessionId}'s`,
      );
    }
    if (entry.launcher !== undefined && span.resourceAttributes?.["session.id"] !== entry.launcher) {
      fail(
        `${label}: exported with resource session.id ${show(span.resourceAttributes?.["session.id"])}, its session's launcher is ${entry.launcher}`,
      );
    }
    const startSkew = entry.windowStart - span.startMillis;
    const endSkew = span.endMillis - entry.windowEnd;
    worstStartSkew = Math.max(worstStartSkew, startSkew);
    worstEndSkew = Math.max(worstEndSkew, endSkew);
    if (span.startMillis > span.endMillis) {
      fail(`${label}: starts after it ends`);
    }
    const floor = entry.startFloor ?? entry.windowStart;
    if (
      span.startMillis < floor - WINDOW_TOLERANCE_MILLIS ||
      span.startMillis > entry.windowStart + WINDOW_TOLERANCE_MILLIS
    ) {
      fail(
        `${label}: starts at ${String(span.startMillis)}, outside ${String(floor)}..${String(entry.windowStart)} (what preceded it in its thread .. its arrival, ±${String(WINDOW_TOLERANCE_MILLIS)} ms)`,
      );
    }
    if (endSkew > WINDOW_TOLERANCE_MILLIS || span.endMillis < entry.firstByte - WINDOW_TOLERANCE_MILLIS) {
      fail(
        `${label}: ends at ${String(span.endMillis)}, outside the response's window ${String(entry.firstByte)}..${String(entry.windowEnd)} (±${String(WINDOW_TOLERANCE_MILLIS)} ms)`,
      );
    }
    requestResults.push({
      ...entry,
      found: found.length,
      startSkewMillis: startSkew,
      endSkewMillis: endSkew,
      subagentId: attributes["otelhook.subagent.id"],
    });
  }

  const others = generations.filter((span) => !expectedIds.has(span.attributes?.["otelhook.generation.id"]));
  const turnGenerations = others.filter((span) => span.attributes?.["otelhook.subagent.id"] === undefined);
  const subagentRunGenerations = others.filter((span) => span.attributes?.["otelhook.subagent.id"] !== undefined);
  for (const span of others.filter(hasUsage)) {
    const what = span.attributes?.["otelhook.subagent.id"] === undefined ? "in the main thread" : "in a subagent";
    fail(
      `a generation ${what} that is none of the mock's requests carries usage ${show(fromSpan(span.attributes))} (otelhook.generation.id ${String(span.attributes?.["otelhook.generation.id"])}, session ${String(span.attributes?.["otelhook.session.id"])}): a turn or subagent-run generation restating usage, or a request counted twice`,
    );
  }
  const turnCount = sessions.reduce((sum, session) => sum + session.turns.length, 0);
  if (turnGenerations.length < turnCount) {
    fail(`${String(turnGenerations.length)} turn generation(s) for ${String(turnCount)} turn(s)`);
  }
  const subagentStops = [...stops.values()].filter((stop) => stop.kind === "subagent").length;
  if (subagentRunGenerations.length !== subagentStops) {
    fail(
      `${String(subagentRunGenerations.length)} subagent-run generation(s) for ${String(subagentStops)} subagent run(s)`,
    );
  }

  // 4. Totals: generations = the mock = what Claude Code printed.
  const otlpTotal = requestResults
    .filter((entry) => entry.found > 0)
    .reduce((sum, entry) => addCanonical(sum, fromSpan(byId.get(entry.generationId)[0].attributes)), ZERO);
  const mockTotal = canonical(sumUsage(scripted.map((request) => request.usage)));
  if (!sameCanonical(otlpTotal, mockTotal)) {
    fail(`generations sum to ${show(otlpTotal)}, the mock served ${show(mockTotal)}`);
  }
  // What Claude Code printed (`claude -p --output-format json`), per session.
  // `modelUsage` covers every model the session used, subagents included;
  // `usage` is the last turn's main thread only (a background subagent's
  // notification turn prints zeros there). A `--resume`d process restores the
  // session's cost state, so what it prints is the session's running total:
  // it replaces, rather than adds to, what the earlier turns printed.
  const sessionPrinted = (session, field) => {
    let total;
    for (const turn of session.turns) {
      const value = turn.printed?.[field];
      if (value === undefined) {
        return undefined;
      }
      total = turn.resume || total === undefined ? value : sumUsage([total, value]);
    }
    return total;
  };
  const printedTotal = (field) => {
    const perSession = sessions.map((session) => sessionPrinted(session, field));
    return perSession.every((entry) => entry !== undefined) ? canonical(sumUsage(perSession)) : undefined;
  };
  const printedUsage = printedTotal("usage");
  const printedModelUsage = printedTotal("modelUsage");
  if (printedModelUsage === undefined) {
    fail("a `claude -p --output-format json` turn printed no usage");
  } else if (!sameCanonical(otlpTotal, printedModelUsage)) {
    fail(
      `generations sum to ${show(otlpTotal)}, Claude Code printed ${show(printedModelUsage)} (modelUsage, every model)`,
    );
  }

  // 5. The metrics agree with the spans.
  const metricTotals = tokenMetricTotals(input.metricPoints);
  const metricCanonical = {
    input: metricTotals.input ?? 0,
    output: metricTotals.output ?? 0,
    cacheRead: metricTotals.cache_read ?? 0,
    cacheCreation: metricTotals.cache_creation ?? 0,
  };
  if (!sameCanonical(metricCanonical, mockTotal)) {
    fail(`gen_ai.client.token.usage sums to ${show(metricCanonical)}, the mock served ${show(mockTotal)}`);
  }

  // 6. Redelivered stops count nothing again.
  const replayedUsage = replaySpans.filter((span) => isGeneration(span) && hasUsage(span));
  if (replayedUsage.length > 0) {
    fail(`redelivered stops exported ${String(replayedUsage.length)} usage-bearing generation(s) again`);
  }
  for (const replay of replays) {
    if (replay.code !== 0) {
      fail(`redelivering ${replay.name} exited ${String(replay.code)}`);
    }
  }

  return {
    ok: failures.length === 0,
    failures,
    counts: {
      mockRequests: served.length,
      scriptedRequests: scripted.length,
      expectedGenerations: expected.length,
      requestGenerations: requestResults.filter((entry) => entry.found > 0).length,
      turnGenerations: turnGenerations.length,
      subagentRunGenerations: subagentRunGenerations.length,
      stops: stops.size,
      mergedGenerations: expected.filter((entry) => entry.merged > 1).length,
      replayedStops: replays.length,
      replayedUsageGenerations: replayedUsage.length,
    },
    totals: {
      mock: { ...mockTotal, canonicalInput: mockTotal.input },
      otlp: otlpTotal,
      metrics: metricCanonical,
      claudePrinted: { usage: printedUsage, modelUsage: printedModelUsage },
    },
    window: {
      toleranceMillis: WINDOW_TOLERANCE_MILLIS,
      worstStartSkewMillis: worstStartSkew,
      worstEndSkewMillis: worstEndSkew,
    },
    requests: requestResults.map(({ messageIds, ...entry }) => ({
      ...entry,
      messages: messageIds.length,
    })),
  };
};

/**
 * Token totals per `gen_ai.token.type` from the metrics destination. The token
 * histogram is cumulative across the hook processes of one Claude Code session
 * (its state is in the state directory), and each session's series starts at
 * its own start time, so the last point of each (attributes, start time) is
 * that session's total; the totals add those up, as
 * scripts/e2e-proof/check-evidence.mjs does.
 */
const tokenMetricTotals = (metricPoints) => {
  const last = new Map();
  for (const point of metricPoints.filter((entry) => entry.name === "gen_ai.client.token.usage")) {
    const attributes = Object.entries(point.attributes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    last.set(JSON.stringify([attributes, String(point.startTimeUnixNanos)]), point);
  }
  const totals = {};
  for (const point of last.values()) {
    const type = String(point.attributes["gen_ai.token.type"]);
    totals[type] = (totals[type] ?? 0) + (point.histogram?.sum ?? 0);
  }
  return totals;
};

/**
 * One session's request generations against its own mock's log, for the
 * concurrency scenarios: every request it served is one generation of this
 * session with that request's usage, and no other usage-bearing generation
 * claims this session. One stop per turn and no more than 128 requests, so no
 * merging.
 */
export const checkSessionRequestGenerations = ({ spans, sessionId, served }) => {
  const failures = [];
  const scripted = served.filter((request) => request.scripted);
  const usageGenerations = spans.filter((span) => isGeneration(span) && hasUsage(span));
  const expectedIds = new Set();
  for (const request of scripted) {
    const generationId = ids.newOpaqueId(["claude-request", sessionId, request.messageId]);
    expectedIds.add(generationId);
    const found = usageGenerations.filter((span) => span.attributes?.["otelhook.generation.id"] === generationId);
    if (found.length !== 1) {
      failures.push(`session ${sessionId}: request ${request.messageId} exported ${String(found.length)} time(s)`);
      continue;
    }
    const actual = fromSpan(found[0].attributes);
    const wanted = canonical(request.usage);
    if (!sameCanonical(actual, wanted)) {
      failures.push(
        `session ${sessionId}: request ${request.messageId} usage ${show(actual)}, the mock served ${show(wanted)}`,
      );
    }
    if (found[0].attributes?.["otelhook.session.id"] !== sessionId) {
      failures.push(
        `session ${sessionId}: request ${request.messageId} exported under ${show(found[0].attributes?.["otelhook.session.id"])}`,
      );
    }
  }
  const foreign = usageGenerations.filter(
    (span) =>
      span.attributes?.["otelhook.session.id"] === sessionId &&
      !expectedIds.has(span.attributes?.["otelhook.generation.id"]),
  );
  if (foreign.length > 0) {
    failures.push(
      `session ${sessionId}: ${String(foreign.length)} usage-bearing generation(s) that are none of its requests`,
    );
  }
  if (scripted.length === 0) {
    failures.push(`session ${sessionId}: its mock served no scripted request`);
  }
  return { failures, counts: { sessionId, requests: scripted.length, foreign: foreign.length } };
};
