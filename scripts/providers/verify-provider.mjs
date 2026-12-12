#!/usr/bin/env node
// The provider factory's verify pipeline for ONE provider adapter.
//
// Usage:
//   npm run provider:verify -- <provider-id>            # full pipeline
//   npm run provider:verify -- <provider-id> --no-build # reuse an existing dist/
//   npm run provider:verify -- --all                    # every registered provider
//
// Steps, each fatal:
//   1. fixtures   — provenance sidecars and forbidden-content scan (all fixtures)
//   2. conformance — tests/providers/conformance.test.ts for this provider only
//   3. unit       — the provider's own suite, tests/providers/<dir>/ (if present)
//   4. build      — tsup, so the CLI steps exercise the shipped bundle
//   5. catalog    — `otel-hook providers --json` lists the provider
//   6. e2e        — the built CLI ingests the kit's privacy probe, exports it to a
//                   local OTLP receiver, writes exactly the protocol's stdout, and
//                   never puts the probe's secret on the wire
//
// This is the same bar `npm run check` / `har env verify --full` hold every
// provider to; running it for one provider is just the fast loop while building
// an adapter. It never touches the network beyond 127.0.0.1.
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const args = process.argv.slice(2);
const all = args.includes("--all");
const skipBuild = args.includes("--no-build");
const providerId = args.find((arg) => !arg.startsWith("--"));

if (!all && providerId === undefined) {
  process.stderr.write("usage: npm run provider:verify -- <provider-id> [--no-build] | --all\n");
  process.exit(2);
}

const npx = process.platform === "win32" ? "npx.cmd" : "npx";
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

const run = (label, command, commandArgs, env = {}) => {
  process.stdout.write(`\n==> ${label}\n`);
  const result = spawnSync(command, commandArgs, {
    cwd: REPO_ROOT,
    stdio: "inherit",
    env: { ...process.env, ...env },
  });
  if (result.status !== 0) {
    process.stderr.write(`\nprovider:verify: step "${label}" failed\n`);
    process.exit(result.status ?? 1);
  }
};

/** Provider ids whose source directory is not the id itself. */
const LEGACY_DIRS = { "claude-code": "claude", "gemini-cli": "gemini" };
const providerTestDir = (id) => path.join("tests", "providers", LEGACY_DIRS[id] ?? id);

const conformanceEnv = all ? {} : { CONFORMANCE_PROVIDER: providerId };
const scope = all ? "every provider" : providerId;

run("fixtures: provenance and forbidden content", "node", ["scripts/fixtures/validate-fixtures.mjs"]);
run(`conformance: ${scope}`, npx, ["vitest", "run", "tests/providers/conformance.test.ts"], conformanceEnv);

if (!all) {
  const dir = providerTestDir(providerId);
  const hasTests =
    existsSync(path.join(REPO_ROOT, dir)) &&
    readdirSync(path.join(REPO_ROOT, dir)).some((name) => name.endsWith(".test.ts"));
  if (hasTests) {
    run(`unit: ${dir}`, npx, ["vitest", "run", dir]);
  } else {
    process.stdout.write(`\n==> unit: no tests in ${dir}/ yet — add provider-specific tests there\n`);
  }
}

if (!skipBuild) {
  run("build", npm, ["run", "build", "--silent"]);
}

process.stdout.write("\n==> catalog: otel-hook providers --json\n");
const listing = spawnSync("node", ["dist/cli.js", "providers", "--json"], { cwd: REPO_ROOT, encoding: "utf8" });
if (listing.status !== 0) {
  process.stderr.write(listing.stderr);
  process.exit(listing.status ?? 1);
}
const ids = JSON.parse(listing.stdout).map((entry) => entry.id);
if (!all && !ids.includes(providerId)) {
  process.stderr.write(
    `provider:verify: the built CLI does not list "${providerId}" (it lists: ${ids.join(", ")}); ` +
      "register a descriptor in src/providers/defaults.ts\n",
  );
  process.exit(1);
}
process.stdout.write(`listed: ${ids.join(", ")}\n`);

run(
  `e2e: built CLI → OTLP for ${scope}`,
  npx,
  ["vitest", "run", "tests/e2e/cli.test.ts", "-t", all ? "every registered provider" : `processes a ${providerId} payload`],
);

process.stdout.write(`\nprovider:verify: ${scope} passed\n`);
