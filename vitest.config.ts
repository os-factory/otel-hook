import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts", "src/**/*.test.ts"],
    // Builds dist/ once up front; see the file for why that cannot be left to
    // the suites that need it.
    globalSetup: ["tests/global-setup.ts"],
    // The e2e and parity suites wait on child processes: the built CLI (30s
    // kill timeout in tests/e2e/harness.ts, spawned several times per test) and
    // the pinned Python reference (60s, in tests/parity/harness/python-spans.ts).
    // A test or hook budget shorter than the child it waits on fails on a
    // loaded machine before the child's own timeout can report anything. One
    // budget that covers the 60s child, instead of per-test overrides that drift.
    testTimeout: 60_000,
    hookTimeout: 60_000,
    coverage: {
      reporter: ["text", "json", "html"],
    },
  },
});
