/**
 * Provider conformance: the checks every shipped provider adapter must pass.
 *
 * Driven entirely by `PROVIDER_DESCRIPTORS` and the per-provider kits in
 * `./conformance/kits.ts`, so a new adapter is held to the same bar as the
 * existing ones the moment it is registered — and cannot be registered without a
 * kit. Set `CONFORMANCE_PROVIDER=<id>` (what `npm run provider:verify` does) to run
 * one provider's checks alone.
 *
 * What is checked, per provider:
 * - it is registered, titled, has a registration-support decision, and an
 *   experimental adapter lists the promotion gates still open;
 * - every recognized hook event either always carries a delivery identity or
 *   documents why not, and the gap table names no unknown event;
 * - hostile non-payloads never throw and never yield a delivery claim;
 * - every sample is detected by its own adapter, never attributed to another
 *   provider, replays through the full hook with no validation, privacy, adapter,
 *   or internal diagnostics, emits only declared lifecycle events, and replays
 *   to byte-identical events;
 * - every hook event is exercised by a sample, or its absence is explained;
 * - the privacy probe's secret never reaches a canonical event;
 * - the hook response is always exit 0 and schema-valid.
 */
import { describe, expect, it } from "vitest";

import { DEFAULT_CONFIG } from "../../src/config/schema.js";
import { findRegistrationSupport } from "../../src/install/support.js";
import { DEFAULT_PRIVACY_POLICY } from "../../src/privacy/policy.js";
import { createPrivacyService } from "../../src/privacy/service.js";
import {
  providerCapabilitiesSchema,
  providerHookResponseSchema,
  readDeliveryClaim,
  readDeliveryGap,
  type ProviderAdapter,
  type ProviderContext,
} from "../../src/providers/adapter.js";
import {
  createDefaultProviderRegistry,
  findProviderDescriptor,
  PROVIDER_DESCRIPTORS,
} from "../../src/providers/defaults.js";
import { createFixedClock } from "../../src/runtime/clock.js";
import { createDeterministicIdGenerator } from "../../src/runtime/ids.js";
import { createNullLogger } from "../../src/runtime/logger.js";
import { createTestHook } from "../../src/testing/index.js";
import type { ConformanceSample, ProviderConformanceKit } from "./conformance/kit.js";
import { CONFORMANCE_KITS } from "./conformance/kits.js";

/** Diagnostic codes a well-formed sample must never raise. */
const FORBIDDEN_DIAGNOSTICS = new Set([
  "schema-validation-failed",
  "privacy-policy-violation",
  "provider-adapter-failure",
  "internal-error",
]);

const HOSTILE_INPUTS: readonly (readonly [string, unknown])[] = [
  ["null", null],
  ["undefined", undefined],
  ["a bare string", "not a payload"],
  ["a number", 42],
  ["an array", [1, 2, 3]],
  ["an empty object", {}],
  ["a nested-only object", { deeply: { nested: true } }],
  ["a known event with a missing session", { hook_event_name: "PostToolUse", hookEventName: "PostToolUse" }],
  ["a known event with a non-string id", { hook_event_name: "PostToolUse", session_id: 7, sessionId: 7 }],
  ["an unrecognized event name", { hook_event_name: "NotAnEvent", session_id: "s", sessionId: "s" }],
  ["a prototype-polluting event name", JSON.parse('{"hook_event_name":"__proto__","__proto__":{"x":1}}')],
];

const context = (): ProviderContext => {
  const privacy = createPrivacyService(DEFAULT_PRIVACY_POLICY);
  return {
    privacy,
    clock: createFixedClock(),
    ids: createDeterministicIdGenerator(),
    logger: createNullLogger(),
    limits: privacy.policy.limits,
  };
};

const adapterFor = (providerId: string): ProviderAdapter => {
  const descriptor = findProviderDescriptor(providerId);
  if (descriptor === undefined) {
    throw new Error(`provider "${providerId}" is not in PROVIDER_DESCRIPTORS`);
  }
  return descriptor.createAdapter();
};

/** Replay payloads through the full hook, exactly as the CLI does with `--provider`. */
const replay = async (providerId: string, samples: readonly { payload: unknown; eventHint?: string }[]) => {
  const harness = createTestHook({
    adapters: [adapterFor(providerId)],
    config: { detection: { minimumConfidence: "weak", allowedProviderIds: [providerId] } },
  });
  const outcomes = [];
  for (const { payload, eventHint } of samples) {
    outcomes.push(
      await harness.hook.ingest({
        payload,
        transport: "hook-stdin",
        providerHint: providerId,
        ...(eventHint === undefined ? {} : { eventHint }),
      }),
    );
  }
  await harness.hook.flush();
  return { outcomes, events: harness.sink.events() };
};

const sampleInput = (sample: ConformanceSample) => ({
  payload: sample.payload,
  transport: "hook-stdin" as const,
  environment: {},
  ...(sample.eventHint === undefined ? {} : { eventHint: sample.eventHint }),
});

const selectedKits = (): readonly ProviderConformanceKit[] => {
  const only = process.env.CONFORMANCE_PROVIDER;
  if (only === undefined || only === "") {
    return CONFORMANCE_KITS;
  }
  const kits = CONFORMANCE_KITS.filter((kit) => kit.providerId === only);
  if (kits.length === 0) {
    throw new Error(`CONFORMANCE_PROVIDER=${only} names no conformance kit`);
  }
  return kits;
};

describe("provider conformance: every registered provider has a kit", () => {
  it("has exactly one kit per descriptor, and no kit for an unregistered provider", () => {
    const registered = PROVIDER_DESCRIPTORS.map((descriptor) => descriptor.id).sort();
    const kitted = CONFORMANCE_KITS.map((kit) => kit.providerId).sort();
    expect(kitted, "add a conformance kit to tests/providers/conformance/kits.ts").toEqual(registered);
  });
});

for (const kit of selectedKits()) {
  const { providerId } = kit;

  describe(`provider conformance: ${providerId}`, () => {
    const adapter = adapterFor(providerId);
    const samples: readonly ConformanceSample[] = kit.samples();

    describe("catalog", () => {
      it("is registered with a title and a consistent maturity", () => {
        const descriptor = findProviderDescriptor(providerId);
        expect(descriptor?.title.trim().length ?? 0).toBeGreaterThan(0);
        expect(adapter.id).toBe(providerId);
        expect(adapter.version.length).toBeGreaterThan(0);
        if (descriptor?.maturity === "experimental") {
          expect(descriptor.promotionGates.length, "an experimental adapter lists its open gates").toBeGreaterThan(0);
        } else {
          expect(descriptor?.promotionGates).toEqual([]);
        }
      });

      it("declares schema-valid capabilities", () => {
        expect(providerCapabilitiesSchema.safeParse(adapter.capabilities).success).toBe(true);
      });

      it("has a registration-support decision, supported or with a stated reason", () => {
        const support = findRegistrationSupport(providerId);
        expect(support, "add an entry to src/install/support.ts").toBeDefined();
        expect(support?.reason.length ?? 0).toBeGreaterThan(0);
      });

      it("is constructed fresh on every call, never shared", () => {
        expect(adapterFor(providerId)).not.toBe(adapter);
      });
    });

    describe("delivery identity", () => {
      it("explains every callback it cannot always identify", () => {
        for (const name of kit.hookEventNames) {
          if (kit.alwaysIdentified.includes(name)) {
            continue;
          }
          expect(readDeliveryGap(adapter, name), `${providerId} ${name} needs a deliveryGaps entry`).toBeDefined();
        }
        const recognized = new Set(kit.hookEventNames);
        for (const documented of Object.keys(adapter.deliveryGaps ?? {})) {
          expect(recognized.has(documented), `${providerId} documents unknown event ${documented}`).toBe(true);
        }
      });

      it("declares coverage that matches whether it can identify anything", () => {
        expect(adapter.capabilities.deliveryIdentifier).not.toBe("all");
        if (adapter.capabilities.deliveryIdentifier === "none") {
          expect(typeof adapter.deliveryIdentity).toBe("undefined");
          expect(kit.alwaysIdentified).toEqual([]);
        } else {
          expect(typeof adapter.deliveryIdentity).toBe("function");
        }
      });
    });

    describe("hostile input", () => {
      for (const [label, payload] of HOSTILE_INPUTS) {
        it(`never throws and claims nothing for ${label}`, async () => {
          const ctx = context();
          const input = { payload, transport: "hook-stdin" as const, environment: {} };
          const detection = adapter.detect(input, ctx);
          expect(() => adapter.identify({ ...input, detection }, ctx)).not.toThrow();
          const read = readDeliveryClaim(adapter, { ...input, detection }, ctx);
          expect(read.claim).toBeUndefined();
          expect(read.rejection).toBeUndefined();

          const { outcomes } = await replay(providerId, [{ payload }]);
          expect(outcomes[0]?.ok).toBe(true);
          const codes = outcomes[0]?.diagnostics.map((info) => info.code) ?? [];
          expect(codes).not.toContain("internal-error");
          expect(codes).not.toContain("provider-adapter-failure");
        });
      }
    });

    describe("samples", () => {
      it("has samples", () => {
        expect(samples.length).toBeGreaterThan(0);
      });

      for (const sample of samples) {
        describe(sample.name, () => {
          it("is detected by its own adapter", () => {
            const detection = adapter.detect(
              sampleInput(sample),
              context(),
            );
            expect(detection.providerId).toBe(providerId);
            expect(detection.confidence).not.toBe("none");
          });

          it("is never attributed to another provider", () => {
            const result = createDefaultProviderRegistry().detect(
              sampleInput(sample),
              context(),
              { ...DEFAULT_CONFIG.detection, minimumConfidence: "weak", allowedProviderIds: [] },
            );
            if (result.status === "selected") {
              if (result.adapter.id !== providerId) {
                expect(kit.sharesProtocolWith ?? [], `attributed to ${result.adapter.id}`).toContain(
                  result.adapter.id,
                );
              }
            } else if (result.status === "ambiguous") {
              const others = result.candidates
                .map((candidate) => candidate.adapter.id)
                .filter((id) => id !== providerId);
              for (const other of others) {
                expect(kit.sharesProtocolWith ?? [], `ambiguous with ${other}`).toContain(other);
              }
            } else {
              expect.fail(`no adapter selected (${result.reason})`);
            }
          });

          it("replays cleanly, emitting only declared lifecycle events", async () => {
            const { outcomes, events } = await replay(providerId, [sample]);
            const codes = outcomes.flatMap((outcome) => outcome.diagnostics.map((info) => info.code));
            for (const code of codes) {
              expect(FORBIDDEN_DIAGNOSTICS.has(code), `diagnostic ${code}`).toBe(false);
            }
            for (const event of events) {
              expect(adapter.capabilities.lifecycleEvents, event.type).toContain(event.type);
            }
          });

          it("replays deterministically", async () => {
            const first = await replay(providerId, [sample]);
            const second = await replay(providerId, [sample]);
            expect(JSON.stringify(second.events)).toBe(JSON.stringify(first.events));
          });
        });
      }

      it("exercises every hook event, or explains the gap", () => {
        const ctx = context();
        const covered = new Set(
          samples.map(
            (sample) =>
              adapter.detect(sampleInput(sample), ctx)
                .sourceEventName,
          ),
        );
        const uncovered = kit.uncoveredEvents ?? {};
        for (const name of kit.hookEventNames) {
          if (Object.prototype.hasOwnProperty.call(uncovered, name)) {
            expect(covered.has(name), `${name} has a sample now; drop it from uncoveredEvents`).toBe(false);
            continue;
          }
          expect(covered.has(name), `no sample exercises ${name}`).toBe(true);
        }
        for (const name of Object.keys(uncovered)) {
          expect(kit.hookEventNames, `uncoveredEvents names unknown event ${name}`).toContain(name);
        }
      });
    });

    describe("privacy", () => {
      it("never lets the probe's secret reach a canonical event", async () => {
        const { outcomes, events } = await replay(providerId, [
          {
            payload: kit.privacyProbe.payload("ses-conformance-probe"),
            ...(kit.privacyProbe.eventHint === undefined ? {} : { eventHint: kit.privacyProbe.eventHint }),
          },
        ]);
        expect(events.length, "the probe must produce at least one event").toBeGreaterThan(0);
        expect(JSON.stringify(events)).not.toContain(kit.privacyProbe.secret);
        expect(JSON.stringify(outcomes.map((outcome) => outcome.diagnostics))).not.toContain(
          kit.privacyProbe.secret,
        );
      });
    });

    describe("hook response", () => {
      it("is always exit 0 and schema-valid, whatever the outcome", () => {
        for (const attribution of ["attributed", "declined", "failed", "not-applicable"] as const) {
          for (const emittedEvents of [0, 3]) {
            const response = adapter.hookResponse({ attribution, emittedEvents, errors: [] }, context());
            expect(providerHookResponseSchema.safeParse(response).success).toBe(true);
            expect(response.exitCode).toBe(0);
          }
        }
      });
    });
  });
}
