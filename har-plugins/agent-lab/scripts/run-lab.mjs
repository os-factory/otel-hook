#!/usr/bin/env node
/**
 * Provider live lab: run a host agent CLI against a scripted LLM mock, with
 * otel-hook registered as hooks, then assert canonical events and frozen
 * token counters.
 *
 * Usage:
 *   node har-plugins/agent-lab/scripts/run-lab.mjs --provider claude-code [--scenario <id>[,<id>]] [--write-fixtures]
 *   node har-plugins/agent-lab/scripts/run-lab.mjs --provider codex
 *   node har-plugins/agent-lab/scripts/run-lab.mjs --scenario concurrency [--only s1,s4]
 *
 * Claude Code runs every scenario in scripts/scenarios/claude-*.json (or the
 * ones named) through scripts/claude-lab.mjs: per-request token generations
 * read from Claude Code's transcript, checked against the mock's request log.
 * `--write-fixtures` also writes each passing scenario's golden fixtures to
 * fixtures/lab/claude-code/.
 *
 * `--scenario concurrency` runs the session-context concurrency scenarios
 * (scripts/concurrency/): many repositories, slots and agents at once, with real
 * `claude`, `codex` and `har` (sandbox HOME) — see AGENT-LAB.md.
 *
 * Env:
 *   AGENT_LAB=0        skip (exit 0)
 *   AGENT_LAB_KEEP=1   keep the temp lab directory
 *   AGENT_LAB_PROVIDER override --provider
 *   AGENT_LAB_REQUIRE=1 fail, rather than skip, when the host CLI is missing (CI)
 *
 * Every OTLP request is also written to <labRoot>/otlp-capture by the e2e proof
 * receiver, and the hooks run with a synthetic launcher profile (`--resource-attr`
 * on the hook command), so the report carries the e2e proof evidence check
 * (scripts/e2e-proof/check-evidence.mjs) for the same run. That check is
 * informational: it does not change the lab's pass/fail.
 */

import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

import { checkEvidence, loadCapture, renderMarkdown } from "../../../scripts/e2e-proof/check-evidence.mjs";
import { assertLab } from "./assert.mjs";
import { startLabCollector } from "./collector.mjs";
import { decodeAllExportedLogRecords, decodeAllExportedMetrics, decodeAllExportedSpans } from "./otlp-decode.mjs";
import { claudeCodeProvider } from "./providers/claude-code.mjs";
import { codexProvider } from "./providers/codex.mjs";
import { runConcurrencyLab } from "./concurrency/run-concurrency.mjs";
import { CLAUDE_SCENARIO_ORDER, runClaudeScenario } from "./claude-lab.mjs";
import { loadClaudeScenarios } from "./scenarios/claude-scenario.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = path.resolve(PLUGIN_ROOT, "..", "..");
const CLI_PATH = path.join(REPO_ROOT, "dist", "cli.js");
const WRAPPER_PATH = path.join(PLUGIN_ROOT, "scripts", "otel-hook-wrapper.mjs");

const registerProvider = (provider) => [
  [provider.id, provider],
  ...provider.aliases.map((alias) => [alias, provider]),
];

const PROVIDERS = Object.freeze(
  Object.fromEntries([...registerProvider(claudeCodeProvider), ...registerProvider(codexProvider)]),
);

const log = (message) => {
  process.stderr.write(`${message}\n`);
};

const quote = (value) => `'${value.replace(/'/g, `'\\''`)}'`;

const flagValue = (name) => {
  const index = process.argv.indexOf(name);
  if (index === -1) {
    return undefined;
  }
  return process.argv[index + 1];
};

const which = async (name) => {
  const parts = (process.env.PATH ?? "").split(path.delimiter);
  for (const dir of parts) {
    if (dir.length === 0) {
      continue;
    }
    const candidate = path.join(dir, name);
    try {
      await access(candidate);
      return candidate;
    } catch {
      // try next
    }
  }
  return undefined;
};

const run = (argv, options) =>
  new Promise((resolve, reject) => {
    const child = spawn(argv[0], argv.slice(1), {
      cwd: options.cwd,
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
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
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      reject(error);
    });
    child.on("close", (code) => {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });

/** A missing host CLI skips the lab, unless AGENT_LAB_REQUIRE=1 (CI) makes it a failure. */
const skip = (reason, { missing = false } = {}) => {
  const required = missing && process.env.AGENT_LAB_REQUIRE === "1";
  const report = { status: required ? "fail" : "skip", reason };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  return required ? 1 : 0;
};

const main = async () => {
  if (process.env.AGENT_LAB === "0" || process.env.CLAUDE_LIVE_LAB === "0") {
    return skip("AGENT_LAB=0");
  }

  if ((flagValue("--scenario") ?? process.env.AGENT_LAB_SCENARIO) === "concurrency") {
    return runConcurrency();
  }

  const requested = flagValue("--provider") ?? process.env.AGENT_LAB_PROVIDER ?? "claude-code";
  const provider = PROVIDERS[requested];
  if (provider === undefined) {
    const known = [...new Set(Object.values(PROVIDERS).map((entry) => entry.id))].join(", ");
    throw new Error(`unknown lab provider "${requested}" (have: ${known}; gemini is not wired yet)`);
  }

  const agentBin = process.env[provider.binEnv] ?? (await which(provider.bin));
  if (agentBin === undefined) {
    return skip(`${provider.bin} CLI not on PATH`, { missing: true });
  }

  await ensureBuilt();

  if (provider.id === "claude-code") {
    return runClaude(agentBin);
  }

  const scenario = JSON.parse(await readFile(path.join(PLUGIN_ROOT, ...provider.scenarioRel), "utf8"));
  const labRoot = await mkdtemp(path.join(tmpdir(), `otel-hook-agent-lab-${provider.id}-`));
  const homeDir = path.join(labRoot, "home");
  const configDir = path.join(labRoot, "agent-config");
  const workspace = path.join(labRoot, "workspace");
  const stateDir = path.join(labRoot, "state");
  const widgetPath = path.join(workspace, scenario.widgetFileName);
  const settingsFile = path.join(workspace, ...provider.settingsRel);
  const hooksJsonl = path.join(labRoot, "hooks.jsonl");
  const mockLog = path.join(labRoot, "mock-requests.jsonl");
  const reportPath = path.join(labRoot, "report.json");
  const captureDir = path.join(labRoot, "otlp-capture");
  const tracesOnlyCaptureDir = path.join(labRoot, "otlp-capture-traces-only");
  const exporterConfigFile = path.join(labRoot, "otel-hook.json");
  const launcherSessionId = `agent-lab-${provider.id}-session`;

  await mkdir(homeDir, { recursive: true });
  await mkdir(configDir, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await mkdir(stateDir, { recursive: true });
  await mkdir(path.dirname(settingsFile), { recursive: true });
  await writeFile(widgetPath, scenario.widgetContents);
  if (typeof provider.prepareWorkspace === "function") {
    await provider.prepareWorkspace({ workspace, scenario, labRoot });
  }

  const collector = await startLabCollector({ captureDir });
  // A second destination that subscribes to traces only (issue #69): it must
  // receive the session's spans and no metrics.
  const tracesOnly = await startLabCollector({ captureDir: tracesOnlyCaptureDir });
  await writeFile(
    exporterConfigFile,
    `${JSON.stringify(
      { exporter: { destinations: [{ name: "traces-only", endpoint: tracesOnly.tracesUrl, signals: ["traces"] }] } },
      null,
      2,
    )}\n`,
  );
  const mock = await provider.startMock({ scenario, widgetPath, logPath: mockLog });
  log(`==> ${provider.id} mock at ${mock.url}`);
  log(`==> OTLP collector traces ${collector.tracesUrl}`);

  const hookCommand = [
    process.execPath,
    quote(WRAPPER_PATH),
    "--hooks-jsonl",
    quote(hooksJsonl),
    "--",
    process.execPath,
    quote(CLI_PATH),
    "run",
    "--provider",
    provider.otelProviderId,
    "--endpoint",
    quote(collector.tracesUrl),
    "--logs",
    "--logs-endpoint",
    quote(collector.logsUrl),
    // Hook-derived metrics to the default destination (issue #69); the URL is
    // derived from --endpoint (/v1/traces -> /v1/metrics).
    "--metrics",
    // otel-hook reads the agent's usage itself, as a real installation does.
    provider.usageFlag,
    "--config-file",
    quote(exporterConfigFile),
    "--state-dir",
    quote(stateDir),
    "--log-level",
    "warn",
    "--timeout-ms",
    "15000",
    "--flush-timeout-ms",
    "5000",
    // A synthetic launcher profile (Factory Commits telemetry profile), so the
    // evidence check sees what a HAR 2.0 slot would put on the resource. On the
    // hook command, not in the agent's environment: Claude Code 2.1.x was
    // observed not to pass OTEL_* variables through to hook processes.
    ...[
      `session.id=${launcherSessionId}`,
      "factory.work_unit.id=agent-lab",
      "factory.producer.name=otel-hook-agent-lab",
      "vcs.repository.url.full=https://example.invalid/agent-lab.git",
      "vcs.ref.head.name=agent-lab",
    ].flatMap((attribute) => ["--resource-attr", quote(attribute)]),
  ].join(" ");

  log("==> otel-hook setup");
  const setup = await run(
    [
      process.execPath,
      CLI_PATH,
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
      "30",
    ],
    { cwd: REPO_ROOT, env: process.env, timeoutMs: 30_000 },
  );
  await writeFile(path.join(labRoot, "setup.stdout"), setup.stdout);
  await writeFile(path.join(labRoot, "setup.stderr"), setup.stderr);
  if (setup.code !== 0) {
    throw new Error(`otel-hook setup failed:\n${setup.stderr || setup.stdout}`);
  }
  if (provider.mirrorProjectHooksToConfigDir === true) {
    const mirrored = path.join(configDir, "hooks.json");
    await writeFile(mirrored, await readFile(settingsFile, "utf8"));
  }

  const agentEnv = provider.isolateEnv({
    homeDir,
    configDir,
    labRoot,
    mockUrl: mock.url,
    hooksJsonl,
  });
  if (typeof provider.prepareHome === "function") {
    await provider.prepareHome({ homeDir, configDir, mockUrl: mock.url, scenario, labRoot });
  }

  log(`==> ${provider.bin} (print, hooks on, mocked API)`);
  const agent = await run(
    [
      agentBin,
      ...provider.agentArgv({
        scenario,
        settingsFile,
        debugFile: path.join(labRoot, "agent-debug.log"),
      }),
    ],
    { cwd: workspace, env: agentEnv, timeoutMs: 120_000 },
  );
  await writeFile(path.join(labRoot, "agent.stdout"), agent.stdout);
  await writeFile(path.join(labRoot, "agent.stderr"), agent.stderr);

  let hooksText = "";
  try {
    hooksText = await readFile(hooksJsonl, "utf8");
  } catch {
    hooksText = "";
  }

  let agentResult;
  try {
    agentResult = JSON.parse(agent.stdout);
  } catch {
    const completed = agent.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return undefined;
        }
      })
      .filter((row) => row?.type === "turn.completed")
      .at(-1);
    agentResult = completed;
  }

  const spans = decodeAllExportedSpans(collector.bodiesFor("/v1/traces"));
  const logs = decodeAllExportedLogRecords(collector.bodiesFor("/v1/logs"));
  const metricPoints = decodeAllExportedMetrics(collector.bodiesFor("/v1/metrics"));
  const metricsAssertion = summarizeLabMetrics({
    metricPoints,
    launcherSessionId,
    tracesOnlyPaths: tracesOnly.requests.map((request) => request.path),
    wireText: collector.latin1(),
    forbid: [scenario.secret],
  });
  const assertion = assertLab({
    scenario,
    provider,
    hooksJsonl: hooksText,
    spans,
    logs,
    wireText: collector.latin1(),
    agentStdout: agent.stdout,
    agentResult,
    agentExitCode: agent.code,
  });
  await collector.close();
  await tracesOnly.close();
  let evidence;
  try {
    evidence = checkEvidence([await loadCapture(captureDir)], {
      provider: provider.id,
      sessionId: launcherSessionId,
      workUnitId: "agent-lab",
      expectTools: [scenario.toolName],
      ...(scenario.canonicalStopUsage === undefined
        ? {}
        : {
            expectUsage: {
              input: scenario.canonicalStopUsage.inputTokens,
              output: scenario.canonicalStopUsage.outputTokens,
              cache_read: scenario.canonicalStopUsage.cachedInputTokens,
            },
          }),
      forbid: [labRoot, scenario.secret],
      expectMetricsRequired: true,
    });
    await writeFile(path.join(labRoot, "evidence.md"), renderMarkdown(evidence));
  } catch (error) {
    evidence = { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  const ok = assertion.ok && metricsAssertion.ok;
  const report = {
    status: ok ? "pass" : "fail",
    provider: provider.id,
    labRoot,
    mockUrl: mock.url,
    mockRequests: mock.requests,
    collectorRequests: collector.requests.map((request) => ({ path: request.path, bytes: request.body.length })),
    setup: { code: setup.code, stdout: setup.stdout },
    agent: { code: agent.code, stderrTail: agent.stderr.slice(-4000) },
    assertion,
    metrics: metricsAssertion,
    captureDir,
    tracesOnlyCaptureDir,
    evidence,
  };
  await writeFile(reportPath, `${JSON.stringify(report, null, 2)}\n`);

  await mock.close();

  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  log(`==> lab directory ${labRoot}`);
  log(`==> report ${reportPath}`);

  if (process.env.AGENT_LAB_KEEP !== "1" && process.env.CLAUDE_LIVE_LAB_KEEP !== "1" && ok) {
    await rm(labRoot, { recursive: true, force: true });
  }

  return ok ? 0 : 1;
};

const ensureBuilt = async () => {
  try {
    await access(CLI_PATH);
  } catch {
    log("==> building otel-hook CLI");
    const built = await run(["npm", "run", "build"], { cwd: REPO_ROOT, env: process.env, timeoutMs: 120_000 });
    if (built.code !== 0) {
      process.stderr.write(built.stderr);
      throw new Error("npm run build failed");
    }
  }
};

/** Claude Code: every token scenario (or the ones `--scenario` names), one lab directory each. */
const runClaude = async (agentBin) => {
  const scenarios = await loadClaudeScenarios();
  const requested = flagValue("--scenario") ?? process.env.AGENT_LAB_SCENARIO;
  const ids = requested === undefined ? CLAUDE_SCENARIO_ORDER : requested.split(",").map((id) => id.trim());
  const selected = ids.map((id) => {
    const scenario = scenarios.find((candidate) => candidate.id === id || candidate.id === `claude-${id}`);
    if (scenario === undefined) {
      throw new Error(`unknown Claude Code scenario "${id}" (have: ${scenarios.map((entry) => entry.id).join(", ")})`);
    }
    return scenario;
  });
  const version = await run([agentBin, "--version"], { cwd: REPO_ROOT, env: { PATH: process.env.PATH ?? "" }, timeoutMs: 30_000 });
  const agentVersion = /\d+\.\d+\.\d+/.exec(version.stdout)?.[0];
  const otelHookVersion = JSON.parse(await readFile(path.join(REPO_ROOT, "package.json"), "utf8")).version;
  const writeFixtures = process.argv.includes("--write-fixtures");
  const labRoot = await mkdtemp(path.join(tmpdir(), "otel-hook-agent-lab-claude-code-"));
  log(`==> claude ${agentVersion ?? "(unknown version)"}, otel-hook ${String(otelHookVersion)}, ${String(selected.length)} scenario(s)`);

  const results = [];
  for (const scenario of selected) {
    const scenarioRoot = path.join(labRoot, scenario.id);
    await mkdir(scenarioRoot, { recursive: true });
    const startedAt = Date.now();
    let result;
    try {
      result = await runClaudeScenario({
        scenario,
        labRoot: scenarioRoot,
        agentBin,
        cliPath: CLI_PATH,
        wrapperPath: WRAPPER_PATH,
        repoRoot: REPO_ROOT,
        log,
        agentVersion,
        otelHookVersion,
        ...(writeFixtures ? { fixturesDir: path.join(REPO_ROOT, "fixtures", "lab", "claude-code") } : {}),
      });
    } catch (error) {
      result = { scenario: scenario.id, status: "fail", error: error instanceof Error ? error.stack ?? error.message : String(error) };
    }
    result.millis = Date.now() - startedAt;
    await writeFile(path.join(scenarioRoot, "report.json"), `${JSON.stringify(result, null, 2)}\n`);
    log(`==> ${scenario.id}: ${String(result.status)} (${String(Math.round(result.millis / 1000))} s)`);
    for (const failure of [
      ...(result.tokens?.failures ?? []),
      ...(result.generic?.failures ?? []),
      ...(result.privacy?.failures ?? []),
      ...(result.metrics?.failures ?? []),
      ...(result.error === undefined ? [] : [result.error]),
    ]) {
      log(`    - ${failure}`);
    }
    results.push(result);
  }

  const ok = results.every((result) => result.status === "pass");
  const summary = {
    status: ok ? "pass" : "fail",
    provider: "claude-code",
    claudeCode: agentVersion,
    otelHook: otelHookVersion,
    labRoot,
    scenarios: results.map((result) => ({
      scenario: result.scenario,
      status: result.status,
      seconds: Math.round(result.millis / 100) / 10,
      ...(result.tokens === undefined
        ? {}
        : { counts: result.tokens.counts, totals: result.tokens.totals, window: result.tokens.window }),
      failures: [
        ...(result.tokens?.failures ?? []),
        ...(result.generic?.failures ?? []),
        ...(result.privacy?.failures ?? []),
        ...(result.metrics?.failures ?? []),
        ...(result.error === undefined ? [] : [result.error]),
      ],
      ...(result.fixtures === undefined ? {} : { fixtures: result.fixtures }),
    })),
  };
  await writeFile(path.join(labRoot, "report.json"), `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  log(`==> lab directory ${labRoot}`);
  if (process.env.AGENT_LAB_KEEP !== "1" && process.env.CLAUDE_LIVE_LAB_KEEP !== "1" && ok) {
    await rm(labRoot, { recursive: true, force: true });
  }
  return ok ? 0 : 1;
};

const runConcurrency = async () => {
  await ensureBuilt();
  const labRoot = await mkdtemp(path.join(tmpdir(), "otel-hook-agent-lab-concurrency-"));
  const report = await runConcurrencyLab({
    labRoot,
    pluginRoot: PLUGIN_ROOT,
    repoRoot: REPO_ROOT,
    cliPath: CLI_PATH,
    wrapperPath: WRAPPER_PATH,
    log,
    only: flagValue("--only"),
  });
  const full = { scenario: "concurrency", labRoot, ...report };
  await writeFile(path.join(labRoot, "report.json"), `${JSON.stringify(full, null, 2)}\n`);
  process.stdout.write(`${JSON.stringify(full, null, 2)}\n`);
  log(`==> lab directory ${labRoot}`);
  if (process.env.AGENT_LAB_KEEP !== "1" && report.status !== "fail") {
    await rm(labRoot, { recursive: true, force: true });
  }
  return report.status === "fail" ? 1 : 0;
};

/**
 * The lab's own metrics verdict (issue #69): the metrics destination received the
 * four hook-derived instruments with the launcher's session id and no account
 * identity, and the traces-only destination received traces and no metrics.
 * Token totals are reported (the last running total of each series) so they can
 * be read next to the agent's own numbers.
 */
const summarizeLabMetrics = ({ metricPoints, launcherSessionId, tracesOnlyPaths, wireText, forbid }) => {
  const required = [
    "gen_ai.client.token.usage",
    "gen_ai.client.operation.duration",
    "otelhook.sessions",
    "otelhook.tool.calls",
  ];
  const names = [...new Set(metricPoints.map((point) => point.name))].sort();
  const last = new Map();
  for (const point of metricPoints) {
    const attributes = Object.entries(point.attributes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    last.set(JSON.stringify([point.name, attributes]), point);
  }
  const final = [...last.values()];
  const tokenTotals = {};
  for (const point of final.filter((entry) => entry.name === "gen_ai.client.token.usage")) {
    const type = String(point.attributes["gen_ai.token.type"]);
    tokenTotals[type] = (tokenTotals[type] ?? 0) + (point.histogram?.sum ?? 0);
  }
  const counters = Object.fromEntries(
    final
      .filter((point) => point.type === "sum")
      .map((point) => [
        `${point.name}${point.attributes["gen_ai.tool.name"] === undefined ? "" : `{${String(point.attributes["gen_ai.tool.name"])},${String(point.attributes["otelhook.outcome"])}}`}`,
        point.value,
      ]),
  );
  const durations = final
    .filter((point) => point.name === "gen_ai.client.operation.duration")
    .map((point) => ({ count: point.histogram?.count, sumSeconds: point.histogram?.sum }));
  const identityKeys = metricPoints.flatMap((point) =>
    [...Object.keys(point.attributes), ...Object.keys(point.resourceAttributes)].filter((key) =>
      /^(user|enduser|organization)\./.test(key),
    ),
  );
  const failures = [];
  for (const name of required) {
    if (!names.includes(name)) {
      failures.push(`metric ${name} was not delivered`);
    }
  }
  if (!metricPoints.every((point) => point.attributes["session.id"] === launcherSessionId)) {
    failures.push("a metric point lacks the launcher's session.id");
  }
  if (identityKeys.length > 0) {
    failures.push(`account identity keys on metrics: ${[...new Set(identityKeys)].join(", ")}`);
  }
  if (forbid.some((value) => value.length > 0 && wireText.includes(value))) {
    failures.push("a forbidden value reached the metrics destination");
  }
  if (tracesOnlyPaths.includes("/v1/metrics")) {
    failures.push("the traces-only destination received metrics");
  }
  if (!tracesOnlyPaths.includes("/v1/traces")) {
    failures.push("the traces-only destination received no traces");
  }
  return {
    ok: failures.length === 0,
    failures,
    names,
    points: metricPoints.length,
    temporality: [...new Set(metricPoints.map((point) => point.temporality))],
    tokenTotals,
    counters,
    durations,
    tracesOnlyRequests: tracesOnlyPaths.reduce((counts, requestPath) => {
      counts[requestPath] = (counts[requestPath] ?? 0) + 1;
      return counts;
    }, {}),
  };
};

try {
  process.exit(await main());
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exit(1);
}
