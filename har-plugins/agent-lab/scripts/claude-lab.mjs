/**
 * Claude Code token lab: run each scenario (scripts/scenarios/claude-*.json)
 * the way a real installation runs, and check otel-hook's per-request
 * generations against the mock's own request log.
 *
 * Per scenario: one mock, two OTLP receivers (the default destination, which
 * the assertions read and whose bodies become the golden fixture, and a
 * traces-only destination), one otel-hook state directory, and one or more `claude -p` sessions (in
 * parallel for `parallelSessions`), each a sequence of turns (`--resume` for
 * the later ones). Afterwards every stop payload the hooks received is
 * delivered to otel-hook once more, and the lab checks that nothing new is
 * counted.
 */

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import * as path from "node:path";

import { checkEvidence, loadCapture, renderMarkdown } from "../../../scripts/e2e-proof/check-evidence.mjs";
import { assertLab } from "./assert.mjs";
import { assertClaudeTokens } from "./claude-tokens.mjs";
import { writeClaudeFixtures } from "./claude-fixtures.mjs";
import { startLabCollector } from "./collector.mjs";
import { decodeAllExportedLogRecords, decodeAllExportedMetrics, decodeAllExportedSpans } from "./otlp-decode.mjs";
import { claudeCodeProvider } from "./providers/claude-code.mjs";

const quote = (value) => `'${value.replace(/'/g, `'\\''`)}'`;

/** The order scenarios run in when no `--scenario` is given: cheapest first. */
export const CLAUDE_SCENARIO_ORDER = [
  "claude-read-then-ready",
  "claude-tool-loop",
  "claude-split-response",
  "claude-subagent",
  "claude-subagent-background",
  "claude-resume",
  "claude-resume-fork",
  "claude-concurrent-sessions",
  "claude-many-requests",
];

export const run = (argv, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd: options.cwd,
      env: options.env,
      stdio: [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer =
      options.timeoutMs === undefined
        ? undefined
        : setTimeout(() => {
            child.kill("SIGKILL");
          }, options.timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      if (timer !== undefined) clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      if (timer !== undefined) clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
    if (options.input !== undefined) {
      child.stdin.end(options.input);
    }
  });

const parseJsonOutput = (stdout) => {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
};

const readJsonl = async (file) => {
  try {
    return (await readFile(file, "utf8"))
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
};

/** Every model-thread usage figure Claude Code printed for one turn. */
const printedUsage = (result) => {
  const usage = result?.usage;
  const models = result?.modelUsage ?? {};
  const byModel = Object.values(models).reduce(
    (sum, entry) => ({
      input_tokens: sum.input_tokens + (entry.inputTokens ?? 0),
      output_tokens: sum.output_tokens + (entry.outputTokens ?? 0),
      cache_read_input_tokens: sum.cache_read_input_tokens + (entry.cacheReadInputTokens ?? 0),
      cache_creation_input_tokens: sum.cache_creation_input_tokens + (entry.cacheCreationInputTokens ?? 0),
    }),
    {
      input_tokens: 0,
      output_tokens: 0,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
    },
  );
  return {
    usage:
      usage === undefined
        ? undefined
        : {
            input_tokens: usage.input_tokens ?? 0,
            output_tokens: usage.output_tokens ?? 0,
            cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
            cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
          },
    modelUsage: byModel,
    models: Object.keys(models),
  };
};

/**
 * Run one scenario end to end and return its report.
 *
 * @param {object} ctx
 * @param {object} ctx.scenario     expanded scenario
 * @param {string} ctx.labRoot      directory for this scenario
 * @param {string} ctx.agentBin     the `claude` executable
 * @param {string} ctx.cliPath      built otel-hook CLI
 * @param {string} ctx.wrapperPath  otel-hook-wrapper.mjs
 * @param {string} ctx.repoRoot
 * @param {(line: string) => void} ctx.log
 * @param {string} [ctx.agentVersion]
 * @param {string} [ctx.otelHookVersion]
 * @param {string} [ctx.fixturesDir] write golden fixtures there
 */
export const runClaudeScenario = async (ctx) => {
  const { scenario, labRoot, agentBin, cliPath, wrapperPath, repoRoot, log } = ctx;
  const provider = claudeCodeProvider;
  const homeDir = path.join(labRoot, "home");
  const configDir = path.join(labRoot, "agent-config");
  const sharedDir = path.join(labRoot, "workspace");
  const stateDir = path.join(labRoot, "state");
  const payloadsDir = path.join(labRoot, "stop-payloads");
  const widgetPath = path.join(sharedDir, scenario.widgetFileName);
  const hooksJsonl = path.join(labRoot, "hooks.jsonl");
  const mockLog = path.join(labRoot, "mock-requests.jsonl");
  const captureDir = path.join(labRoot, "otlp-capture");
  const tracesOnlyCaptureDir = path.join(labRoot, "otlp-capture-traces-only");
  const exporterConfigFile = path.join(labRoot, "otel-hook.json");
  const launcherSessionId = `agent-lab-${scenario.id}`;
  // Parallel sessions run as separate HAR slots would: each in a workspace of
  // its own, with its own launcher session id. Two sessions under one launcher
  // id export the same metric series identity, which no receiver can split
  // when they start in the same millisecond (see AGENT-LAB.md).
  const parallel = scenario.parallelSessions !== undefined;

  for (const dir of [homeDir, configDir, sharedDir, stateDir]) {
    await mkdir(dir, { recursive: true });
  }
  await writeFile(widgetPath, scenario.widgetContents);

  const collector = await startLabCollector({ captureDir });
  const tracesOnly = await startLabCollector({
    captureDir: tracesOnlyCaptureDir,
  });
  await writeFile(
    exporterConfigFile,
    `${JSON.stringify(
      {
        exporter: {
          destinations: [
            // Issue #69: a destination that subscribes to traces only gets no metrics.
            {
              name: "traces-only",
              endpoint: tracesOnly.tracesUrl,
              signals: ["traces"],
            },
          ],
        },
      },
      null,
      2,
    )}\n`,
  );
  const runToken = randomUUID().replace(/-/g, "").slice(0, 8);
  const mock = await provider.startMock({
    scenario,
    widgetPath,
    logPath: mockLog,
    runToken,
  });

  const otelHookArgsFor = (launcher) => [
    "run",
    "--provider",
    provider.otelProviderId,
    "--endpoint",
    collector.tracesUrl,
    "--logs",
    "--logs-endpoint",
    collector.logsUrl,
    "--metrics",
    provider.usageFlag,
    "--config-file",
    exporterConfigFile,
    "--state-dir",
    stateDir,
    "--log-level",
    "warn",
    "--timeout-ms",
    "15000",
    "--flush-timeout-ms",
    "5000",
    ...[
      `session.id=${launcher}`,
      "factory.work_unit.id=agent-lab",
      "factory.producer.name=otel-hook-agent-lab",
      "vcs.repository.url.full=https://example.invalid/agent-lab.git",
      "vcs.ref.head.name=agent-lab",
    ].flatMap((attribute) => ["--resource-attr", attribute]),
  ];

  /** A workspace with the hooks installed by `otel-hook setup`, as a user would. */
  const prepareWorkspace = async (workspace, launcher) => {
    const settingsFile = path.join(workspace, ...provider.settingsRel);
    await mkdir(path.dirname(settingsFile), { recursive: true });
    const otelHookArgs = otelHookArgsFor(launcher);
    const hookCommand = [
      process.execPath,
      quote(wrapperPath),
      "--hooks-jsonl",
      quote(hooksJsonl),
      "--payloads-dir",
      quote(payloadsDir),
      "--",
      process.execPath,
      quote(cliPath),
      ...otelHookArgs.map(quote),
    ].join(" ");
    const setup = await run(
      [
        process.execPath,
        cliPath,
        "setup",
        "--provider",
        provider.otelProviderId,
        "--scope",
        "project",
        "--project-dir",
        workspace,
        "--home-dir",
        homeDir,
        "--settings-file",
        settingsFile,
        "--hook-command",
        hookCommand,
        "--timeout-seconds",
        "60",
      ],
      { cwd: repoRoot, env: process.env, timeoutMs: 30_000 },
    );
    if (setup.code !== 0) {
      throw new Error(`otel-hook setup failed:\n${setup.stderr || setup.stdout}`);
    }
    return { workspace, settingsFile, launcher, otelHookArgs };
  };

  const agentEnv = provider.isolateEnv({
    homeDir,
    configDir,
    labRoot,
    mockUrl: mock.url,
    hooksJsonl,
  });
  const sessionCount = scenario.parallelSessions ?? scenario.sessions.length;
  let sessionPlans;
  try {
    const shared = parallel ? undefined : await prepareWorkspace(sharedDir, launcherSessionId);
    sessionPlans = [];
    for (let index = 0; index < sessionCount; index += 1) {
      const tag = `s${String(index + 1)}`;
      const ws =
        shared ?? (await prepareWorkspace(path.join(labRoot, `workspace-${tag}`), `${launcherSessionId}-${tag}`));
      sessionPlans.push(sessionPlanFor(index, tag, ws));
    }
  } catch (error) {
    await mock.close();
    await Promise.all([collector.close(), tracesOnly.close()]);
    throw error;
  }
  function sessionPlanFor(index, tag, ws) {
    const template = scenario.sessions[Math.min(index, scenario.sessions.length - 1)];
    return {
      tag,
      ws,
      sessionId: randomUUID(),
      turns: template.turns.map((turn) => ({
        ...turn,
        prompt: turn.prompt.replaceAll("${SESSION}", tag),
      })),
    };
  }

  const runSession = async (plan) => {
    const turns = [];
    for (const [turnIndex, turn] of plan.turns.entries()) {
      const argv = [
        agentBin,
        ...provider.agentArgv({
          scenario,
          settingsFile: plan.ws.settingsFile,
          debugFile: path.join(labRoot, `agent-debug-${plan.tag}-${String(turnIndex + 1)}.log`),
          prompt: turn.prompt,
          ...(turn.resume === true
            ? { resume: plan.sessionId, fork: turn.fork === true }
            : { sessionId: plan.sessionId }),
        }),
      ];
      const startedAtMillis = Date.now();
      const result = await run(argv, {
        cwd: plan.ws.workspace,
        env: agentEnv,
        timeoutMs: scenario.timeoutMs ?? 180_000,
      });
      const endedAtMillis = Date.now();
      await writeFile(path.join(labRoot, `agent-${plan.tag}-${String(turnIndex + 1)}.stdout`), result.stdout);
      await writeFile(path.join(labRoot, `agent-${plan.tag}-${String(turnIndex + 1)}.stderr`), result.stderr);
      const output = parseJsonOutput(result.stdout);
      turns.push({
        index: turnIndex,
        resume: turn.resume === true,
        fork: turn.fork === true,
        code: result.code,
        startedAtMillis,
        endedAtMillis,
        stdout: result.stdout,
        stderrTail: result.stderr.slice(-2000),
        sessionIdPrinted: output?.session_id,
        result: output?.result,
        printed: printedUsage(output),
        numTurns: output?.num_turns,
      });
    }
    return { ...plan, turns };
  };

  log(`==> ${scenario.id}: ${String(sessionCount)} session(s), mock ${mock.url}`);
  const sessions = await Promise.all(sessionPlans.map((plan) => runSession(plan)));
  await mock.flush();
  const servedBeforeReplay = mock.served.length;

  const firstPass = {
    traces: collector.bodiesFor("/v1/traces").length,
    requests: collector.requests.length,
  };

  // Deliver every stop payload again, in the order the hooks received them: a
  // redelivered stop must count nothing a second time.
  let replayed = [];
  try {
    replayed = (await readdir(payloadsDir)).filter((name) => name.endsWith(".json")).sort();
  } catch {
    replayed = [];
  }
  const replays = [];
  for (const name of replayed) {
    const input = await readFile(path.join(payloadsDir, name), "utf8");
    let payloadSession;
    try {
      payloadSession = JSON.parse(input).session_id;
    } catch {
      payloadSession = undefined;
    }
    const ws = (sessionPlans.find((plan) => plan.sessionId === payloadSession) ?? sessionPlans[0]).ws;
    const result = await run([process.execPath, cliPath, ...ws.otelHookArgs], {
      cwd: ws.workspace,
      env: { PATH: process.env.PATH ?? "", HOME: homeDir, TMPDIR: labRoot },
      input,
      timeoutMs: 30_000,
    });
    replays.push({ name, code: result.code });
  }

  const traceBodies = collector.bodiesFor("/v1/traces");
  const spans = decodeAllExportedSpans(traceBodies.slice(0, firstPass.traces));
  const replaySpans = decodeAllExportedSpans(traceBodies.slice(firstPass.traces));
  const logs = decodeAllExportedLogRecords(collector.bodiesFor("/v1/logs"));
  const metricPoints = decodeAllExportedMetrics(collector.bodiesFor("/v1/metrics"));
  const hooks = await readJsonl(hooksJsonl);
  const wireText = [collector.latin1(), tracesOnly.latin1()].join("\n");

  const tokens = await assertClaudeTokens({
    scenario,
    served: mock.served.slice(0, servedBeforeReplay),
    servedAfterReplay: mock.served.slice(servedBeforeReplay),
    sessions,
    spans,
    replaySpans,
    replays,
    metricPoints,
  });

  const allStdout = sessions.flatMap((session) => session.turns.map((turn) => turn.stdout)).join("\n");
  const generic = assertLab({
    scenario: { ...scenario, finalText: scenario.finalText },
    provider,
    hooksJsonl: hooks.map((row) => JSON.stringify(row)).join("\n"),
    spans,
    logs,
    wireText,
    agentStdout: allStdout,
    agentResult: undefined,
    agentExitCode: Math.max(...sessions.flatMap((session) => session.turns.map((turn) => turn.code))),
  });

  const privacy = checkPrivacy({
    scenario,
    prompts: sessionPlans.flatMap((plan) => plan.turns.map((turn) => turn.prompt)),
    wireText,
    logs,
    labRoot,
    homeDir,
  });
  const metrics = summarizeMetrics({
    metricPoints,
    launcherSessionIds: new Set(sessionPlans.map((plan) => plan.ws.launcher)),
    tracesOnlyPaths: tracesOnly.requests.map((request) => request.path),
  });

  await collector.close();
  await tracesOnly.close();
  await mock.close();

  let evidence;
  try {
    evidence = checkEvidence([await loadCapture(captureDir)], {
      provider: provider.id,
      sessionId: sessionPlans[0].ws.launcher,
      workUnitId: "agent-lab",
      expectTools: [scenario.toolName],
      expectUsage: {
        input: tokens.totals.mock.canonicalInput,
        output: tokens.totals.mock.output,
        cache_read: tokens.totals.mock.cacheRead,
      },
      forbid: [labRoot, scenario.secret],
      expectMetricsRequired: true,
    });
    await writeFile(path.join(labRoot, "evidence.md"), renderMarkdown(evidence));
  } catch (error) {
    evidence = {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }

  const ok = tokens.ok && generic.ok && privacy.ok && metrics.ok;
  let fixtures;
  if (ok && ctx.fixturesDir !== undefined) {
    fixtures = await writeClaudeFixtures({
      scenario,
      fixturesDir: ctx.fixturesDir,
      captureDir,
      captureCount: firstPass.requests,
      tokens,
      sessions,
      served: mock.served.slice(0, servedBeforeReplay).filter((request) => request.scripted),
      prompts: sessionPlans.flatMap((plan) => plan.turns.map((turn) => turn.prompt)),
      labRoot,
      homeDir,
      agentVersion: ctx.agentVersion,
      otelHookVersion: ctx.otelHookVersion,
    });
  }

  return {
    scenario: scenario.id,
    status: ok ? "pass" : "fail",
    labRoot,
    sessions: sessions.map((session) => ({
      tag: session.tag,
      sessionId: session.sessionId,
      turns: session.turns.map(({ stdout, ...turn }) => {
        void stdout;
        return turn;
      }),
    })),
    tokens,
    generic: {
      ok: generic.ok,
      failures: generic.failures,
      notes: generic.notes,
      hookEvents: [...new Set(generic.summary.hookEvents)],
    },
    privacy,
    metrics,
    replays,
    evidence: {
      ok: evidence.ok,
      ...(evidence.error === undefined ? {} : { error: evidence.error }),
    },
    ...(fixtures === undefined ? {} : { fixtures }),
  };
};

/**
 * Privacy defaults: the synthetic secret never leaves (wire or hook dumps), no
 * prompt text and no response text is exported, and no lab path either.
 */
const checkPrivacy = ({ scenario, prompts, wireText, logs, labRoot, homeDir }) => {
  const failures = [];
  const forbidden = [
    ["the synthetic secret", scenario.secret],
    ["the lab directory", labRoot],
    ["the sandbox HOME", homeDir],
    ...prompts.map((prompt) => ["a prompt's text", prompt]),
    ...Object.values(scenario.threads).flatMap((thread) =>
      thread.steps.flatMap((step) =>
        (step.blocks ?? [])
          .filter((block) => block.type === "text" && block.text.length >= 12)
          .map((block) => ["a response text", block.text]),
      ),
    ),
  ];
  for (const [what, value] of forbidden) {
    if (typeof value === "string" && value.length > 0 && wireText.includes(value)) {
      failures.push(`${what} reached an OTLP destination`);
    }
  }
  for (const record of logs) {
    const type = record.attributes?.["otelhook.event.type"];
    if (record.body !== undefined && record.body !== "") {
      failures.push(`log record ${String(type)} carried a body; the default is to omit content`);
    }
  }
  return { ok: failures.length === 0, failures: [...new Set(failures)] };
};

/** The metrics destination got the four instruments; the traces-only one got none. */
const summarizeMetrics = ({ metricPoints, launcherSessionIds, tracesOnlyPaths }) => {
  const required = [
    "gen_ai.client.token.usage",
    "gen_ai.client.operation.duration",
    "otelhook.sessions",
    "otelhook.tool.calls",
  ];
  const names = [...new Set(metricPoints.map((point) => point.name))].sort();
  const failures = [];
  for (const name of required) {
    if (!names.includes(name)) failures.push(`metric ${name} was not delivered`);
  }
  if (!metricPoints.every((point) => launcherSessionIds.has(point.attributes["session.id"]))) {
    failures.push("a metric point lacks the launcher's session.id");
  }
  const identityKeys = metricPoints.flatMap((point) =>
    [...Object.keys(point.attributes), ...Object.keys(point.resourceAttributes)].filter((key) =>
      /^(user|enduser|organization)\./.test(key),
    ),
  );
  if (identityKeys.length > 0)
    failures.push(`account identity keys on metrics: ${[...new Set(identityKeys)].join(", ")}`);
  if (tracesOnlyPaths.includes("/v1/metrics")) failures.push("the traces-only destination received metrics");
  if (!tracesOnlyPaths.includes("/v1/traces")) failures.push("the traces-only destination received no traces");
  return {
    ok: failures.length === 0,
    failures,
    names,
    points: metricPoints.length,
  };
};
