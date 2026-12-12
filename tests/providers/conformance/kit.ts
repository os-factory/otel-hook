/**
 * The provider conformance kit: what one provider adapter must hand the shared
 * conformance suite (`tests/providers/conformance.test.ts`).
 *
 * Every adapter in `PROVIDER_DESCRIPTORS` must have exactly one kit, registered in
 * `./kits.ts`. The suite fails when a registered provider has no kit, so a new
 * adapter cannot ship without passing the same detection, privacy, delivery,
 * determinism, and end-to-end checks as every other one. That is the gate the
 * `add-provider` skill and `npm run provider:verify` drive.
 *
 * A kit is data, not tests: everything provider-specific the generic suite needs
 * to know, and nothing it could derive itself. Behaviour that is genuinely
 * provider-specific (a usage mapping, a registration document shape) still
 * belongs in that provider's own test directory.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type ConformanceSample = {
  /** Stable label, usually the fixture file name. */
  readonly name: string;
  /** A raw hook payload exactly as the provider would write it to stdin. */
  readonly payload: unknown;
  /**
   * The event name the registration passes as `otel-hook run --event`, for a
   * protocol whose payload does not name its event (GitHub Copilot). Omit when
   * the payload names it.
   */
  readonly eventHint?: string;
};

export type ProviderConformanceKit = {
  readonly providerId: string;
  /**
   * Every hook event name the adapter recognizes, in the provider's own spelling
   * — the same value `detect` reports as `sourceEventName`.
   */
  readonly hookEventNames: readonly string[];
  /**
   * Events whose well-formed payload always carries a replay-stable identity, so
   * they owe no delivery-gap explanation. Written out, never derived from the
   * resolver: deriving it would make the exhaustiveness check tautological.
   */
  readonly alwaysIdentified: readonly string[];
  /**
   * Well-formed payloads in the provider's protocol. Each must be detected by its
   * own adapter, must not be attributed to another provider, and must replay
   * through the full hook with no validation, privacy, or adapter diagnostics.
   */
  readonly samples: () => readonly ConformanceSample[];
  /**
   * Hook events with no sample, each with the reason. Anything not listed here
   * must be covered by at least one sample.
   */
  readonly uncoveredEvents?: Readonly<Record<string, string>>;
  /**
   * Providers whose hook protocol is shaped like this one's closely enough that a
   * payload with no `--provider` hint may be ambiguous between them, or even
   * attributed to one of them. Registration always passes `--provider`, so this is
   * a documented limit of hint-free detection, not a production misattribution —
   * but it must be declared here, where a reviewer sees it. Attribution to any
   * provider *not* listed fails the suite.
   */
  readonly sharesProtocolWith?: readonly string[];
  /**
   * One end-edge payload carrying `secret` in a content field. The conformance
   * suite proves the secret never reaches a canonical event; the CLI end-to-end
   * suite (`tests/e2e`) proves it never reaches the OTLP wire, and that stdout is
   * exactly `expectedStdout`.
   */
  readonly privacyProbe: {
    readonly payload: (sessionId: string) => Record<string, unknown>;
    /** Exact bytes the provider's protocol requires on stdout. */
    readonly expectedStdout: string;
    /** Text that must never appear in what is exported. */
    readonly secret: string;
    /** As {@link ConformanceSample.eventHint}: passed as `--event` end to end. */
    readonly eventHint?: string;
  };
};

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

const isPayloadFile = (name: string): boolean =>
  name.endsWith(".json") && !name.endsWith(".provenance.json");

/**
 * Load every JSON payload in a repository directory as samples, sorted by name.
 *
 * `exclude` drops files that live beside hook payloads but are not one (a
 * transcript tail, a deliberately malformed payload).
 */
export const loadJsonSamples = (
  relativeDir: string,
  options: { readonly exclude?: (name: string) => boolean } = {},
): readonly ConformanceSample[] => {
  const dir = path.join(REPO_ROOT, relativeDir);
  return readdirSync(dir)
    .filter(isPayloadFile)
    .filter((name) => !(options.exclude?.(name) ?? false))
    .sort()
    .map((name) => ({
      name: `${relativeDir}/${name}`,
      payload: JSON.parse(readFileSync(path.join(dir, name), "utf8")) as unknown,
    }));
};

/** Provenance-checked contract fixtures for a provider: `fixtures/contracts/<dir>`. */
export const loadContractSamples = (
  contractDir: string,
  options: { readonly exclude?: (name: string) => boolean } = {},
): readonly ConformanceSample[] => loadJsonSamples(`fixtures/contracts/${contractDir}`, options);

export const defineConformanceKit = (kit: ProviderConformanceKit): ProviderConformanceKit =>
  Object.freeze(kit);
