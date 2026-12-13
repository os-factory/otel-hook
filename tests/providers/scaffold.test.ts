/**
 * The provider scaffold (`npm run provider:scaffold`) writes the files the
 * provider factory expects, with a provenance sidecar the fixture validator
 * accepts, and never overwrites anything.
 *
 * That the scaffolded adapter compiles and passes the conformance suite once
 * registered is checked by hand when the templates change (see the add-provider
 * skill); this test keeps the generator itself from rotting.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = path.resolve("scripts/providers/scaffold-provider.mjs");
const roots: string[] = [];

const scaffold = (...args: string[]) => {
  const root = mkdtempSync(path.join(tmpdir(), "otel-hook-scaffold-"));
  roots.push(root);
  const result = spawnSync(process.execPath, [SCRIPT, "--root", root, ...args], { encoding: "utf8" });
  return { root, ...result };
};

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe("provider scaffold", () => {
  it("writes the adapter, kit, contract fixture, and evidence record", () => {
    const { root, status, stdout } = scaffold("--id", "acme-agent", "--title", "Acme Agent");
    expect(status).toBe(0);
    for (const file of [
      "src/providers/acme-agent/payload.ts",
      "src/providers/acme-agent/adapter.ts",
      "src/providers/acme-agent/delivery.ts",
      "src/providers/acme-agent/maturity.ts",
      "src/providers/acme-agent/index.ts",
      "tests/providers/acme-agent/conformance.kit.ts",
      "fixtures/contracts/acme-agent/session-start.json",
      "docs/providers/acme-agent.md",
    ]) {
      expect(stdout).toContain(`wrote ${file}`);
    }
    const adapter = readFileSync(path.join(root, "src/providers/acme-agent/adapter.ts"), "utf8");
    expect(adapter).toContain("export const createAcmeAgentAdapter");
    expect(adapter).toContain('export const ACME_AGENT_PROVIDER_ID = "acme-agent"');
    expect(stdout).toContain("npm run provider:verify -- acme-agent");
  });

  it("writes a provenance sidecar whose hash matches its fixture", () => {
    const { root } = scaffold("--id", "acme-agent", "--title", "Acme Agent");
    const dir = path.join(root, "fixtures/contracts/acme-agent");
    const fixture = readFileSync(path.join(dir, "session-start.json"));
    const provenance = JSON.parse(readFileSync(path.join(dir, "session-start.provenance.json"), "utf8")) as {
      sha256: string;
      provider: string;
    };
    expect(provenance.provider).toBe("acme-agent");
    expect(provenance.sha256).toBe(createHash("sha256").update(fixture).digest("hex"));
  });

  it("uses the protocol's own event and session field names", () => {
    const { root } = scaffold("--id", "acme-agent", "--title", "Acme", "--event-field", "kind", "--session-field", "conversation");
    const fixture = JSON.parse(
      readFileSync(path.join(root, "fixtures/contracts/acme-agent/session-start.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(Object.keys(fixture)).toEqual(["kind", "conversation", "cwd"]);
  });

  it("refuses to overwrite an existing provider", () => {
    const first = scaffold("--id", "acme-agent", "--title", "Acme");
    const again = spawnSync(process.execPath, [SCRIPT, "--root", first.root, "--id", "acme-agent", "--title", "Acme"], {
      encoding: "utf8",
    });
    expect(again.status).toBe(1);
    expect(again.stderr).toContain("refusing to overwrite");
  });

  it("rejects an id that is not lowercase and hyphenated", () => {
    for (const id of ["Acme", "acme_agent", "-acme", ""]) {
      expect(scaffold("--id", id, "--title", "Acme").status, id).toBe(2);
    }
  });

  it("writes nothing on --dry-run", () => {
    const { root, stdout, status } = scaffold("--id", "acme-agent", "--title", "Acme", "--dry-run");
    expect(status).toBe(0);
    expect(stdout).toContain("would write src/providers/acme-agent/adapter.ts");
    expect(() => readFileSync(path.join(root, "src/providers/acme-agent/adapter.ts"))).toThrow();
  });
});
