#!/usr/bin/env node
// Scaffold a new provider adapter for the provider factory.
//
// Usage:
//   npm run provider:scaffold -- --id <provider-id> --title "<Agent name>" \
//     [--event-field hook_event_name] [--session-field session_id] [--dry-run] [--root <dir>]
//
// Writes a compiling, *experimental* command-hook adapter skeleton plus
// everything the factory gate expects next to it:
//
//   src/providers/<id>/{payload,adapter,delivery,maturity,index}.ts
//   tests/providers/<id>/conformance.kit.ts
//   fixtures/contracts/<id>/session-start.json (+ .provenance.json)
//   docs/providers/<id>.md                      — the evidence-backed contract record
//
// It never edits existing files. It prints the integration checklist instead
// (descriptor, kit registration, public exports, registration support), because
// those edits are the review-worthy decisions of adding a provider, and the
// conformance suite fails until each is made.
//
// The skeleton models two placeholder events (SessionStart, SessionEnd). Replace
// them with the provider's real, evidenced contract — see the add-provider skill.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const PROVIDER_ID_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const FIELD_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

const parseArgs = (argv) => {
  const options = { eventField: "hook_event_name", sessionField: "session_id", dryRun: false, root: REPO_ROOT };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    switch (flag) {
      case "--id":
        options.id = value;
        index += 1;
        break;
      case "--title":
        options.title = value;
        index += 1;
        break;
      case "--event-field":
        options.eventField = value;
        index += 1;
        break;
      case "--session-field":
        options.sessionField = value;
        index += 1;
        break;
      case "--root":
        // Write somewhere other than this checkout; used by the scaffold's own test.
        options.root = path.resolve(value);
        index += 1;
        break;
      case "--dry-run":
        options.dryRun = true;
        break;
      default:
        throw new Error(`unknown flag ${flag}`);
    }
  }
  if (options.id === undefined || !PROVIDER_ID_PATTERN.test(options.id)) {
    throw new Error("--id is required and must be lowercase and hyphenated (e.g. vscode-copilot)");
  }
  if (options.title === undefined || options.title.trim() === "") {
    throw new Error('--title is required (e.g. "VS Code Copilot")');
  }
  for (const field of [options.eventField, options.sessionField]) {
    if (!FIELD_PATTERN.test(field)) {
      throw new Error(`field name "${field}" must be an identifier`);
    }
  }
  return options;
};

const pascal = (id) =>
  id
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
const constant = (id) => id.replace(/-/g, "_").toUpperCase();
const camel = (id) => {
  const value = pascal(id);
  return value.charAt(0).toLowerCase() + value.slice(1);
};

const templates = ({ id, title, eventField, sessionField }) => {
  const P = pascal(id);
  const C = constant(id);
  const c = camel(id);
  const today = new Date().toISOString().slice(0, 10);
  const fixture = `${JSON.stringify(
    {
      [eventField]: "SessionStart",
      [sessionField]: `ses-contract-${id}-0001`,
      cwd: "/workspace/contract-repo",
    },
    null,
    2,
  )}\n`;
  const provenance = `${JSON.stringify(
    {
      fixture: "session-start.json",
      sourceContract: `TODO: the ${title} documentation or source this payload shape was confirmed against (URL + version)`,
      provider: id,
      capturedDate: today,
      author: "otel-hook provider scaffold (agent)",
      sanitization:
        "Shape only. Every value is invented: ids are fabricated and paths live under a fictional /workspace tree.",
      licenseBasis:
        "Original synthetic authorship: field names reproduce a third-party tool's hook contract, all values are this repository's own.",
      sha256: createHash("sha256").update(fixture).digest("hex"),
      notes: "Scaffold placeholder: replace with fixtures for every hook event the adapter models.",
    },
    null,
    2,
  )}\n`;

  return {
    [`src/providers/${id}/payload.ts`]: `import { z } from "zod";

/**
 * Raw hook payload shapes for ${title}.
 *
 * Provenance: see docs/providers/${id}.md — every field here must be traceable to
 * a primary source recorded there. Fields that are not are reconstructions, and
 * keep this adapter \`experimental\` (see ./maturity.ts).
 *
 * TODO(scaffold): replace the placeholder events with the provider's real hook
 * events and their documented fields.
 */
export const ${C}_HOOK_EVENT_NAMES = ["SessionStart", "SessionEnd"] as const;
export type ${P}HookEventName = (typeof ${C}_HOOK_EVENT_NAMES)[number];

/**
 * Loose shape used only to recognize a malformed-but-clearly-${title} payload, so
 * detection can answer \`weak\` instead of \`none\`. Unknown keys pass through.
 */
export const ${c}WeakShapeSchema = z
  .object({ ${eventField}: z.enum(${C}_HOOK_EVENT_NAMES) })
  .passthrough();

const commonFields = {
  ${sessionField}: z.string().min(1),
  /** Never disclosed: a real filesystem path. Hashed into a workspace identity. */
  cwd: z.string().min(1).optional(),
};

export const ${c}SessionStartPayloadSchema = z.object({
  ${eventField}: z.literal("SessionStart"),
  ...commonFields,
});

export const ${c}SessionEndPayloadSchema = z.object({
  ${eventField}: z.literal("SessionEnd"),
  ...commonFields,
});

export const ${c}HookPayloadSchema = z.discriminatedUnion("${eventField}", [
  ${c}SessionStartPayloadSchema,
  ${c}SessionEndPayloadSchema,
]);
export type ${P}HookPayload = z.infer<typeof ${c}HookPayloadSchema>;
`,
    [`src/providers/${id}/maturity.ts`]: `/**
 * Maturity of the ${title} provider adapter.
 *
 * \`experimental\` until every promotion gate below is closed with evidence
 * recorded in docs/providers/${id}.md.
 */
export const ${C}_PROVIDER_MATURITY = "experimental" as const;

export const ${C}_PROMOTION_GATES: readonly string[] = Object.freeze([
  "confirm every modelled hook event and field against a primary source for a pinned ${title} version",
  "replay a captured, redacted session with zero validation/privacy diagnostics",
]);
`,
    [`src/providers/${id}/delivery.ts`]: `/**
 * Which ${title} callbacks carry an identifier that survives a redelivery.
 *
 * None, until the contract shows one: claiming an identity that is not stable
 * makes the runtime suppress a genuine second callback (see ADR 0007). Every
 * event therefore documents its gap, naming the field that would close it.
 */
export const ${C}_DELIVERY_GAPS: Readonly<Record<string, string>> = Object.freeze({
  SessionStart: "TODO(scaffold): name the payload field that would make SessionStart replay-identifiable",
  SessionEnd: "TODO(scaffold): name the payload field that would make SessionEnd replay-identifiable",
});
`,
    [`src/providers/${id}/adapter.ts`]: `import { createErrorInfo } from "../../errors/index.js";
import { identityClaimSchema, unknownWorkspaceIdentity, type IdentityClaim } from "../../model/identity.js";
import { providerIdSchema, sessionIdSchema, type ProviderId } from "../../model/primitives.js";
import { deriveWorkspaceIdentity } from "../../privacy/workspace.js";
import {
  providerDetectionSchema,
  SILENT_HOOK_RESPONSE,
  unknownDetection,
  type ProviderAdapter,
  type ProviderCapabilities,
  type ProviderContext,
  type ProviderDetection,
  type ProviderDetectionInput,
  type ProviderHookResponse,
  type ProviderIdentityInput,
  type ProviderParseInput,
  type ProviderParseResult,
} from "../adapter.js";
import { createEventFactory } from "../builder.js";
import { ${C}_DELIVERY_GAPS } from "./delivery.js";
import { ${c}HookPayloadSchema, ${c}WeakShapeSchema } from "./payload.js";

export const ${C}_PROVIDER_ID = "${id}" as const;
export const ${C}_ADAPTER_VERSION = "0.1.0";

/** What this adapter can honestly observe. Declare only what the contract shows. */
export const ${C}_CAPABILITIES: ProviderCapabilities = Object.freeze({
  lifecycleEvents: Object.freeze(["session.start", "session.end"] as const),
  usageTemporality: "delta",
  reportsCachedInput: false,
  reportsCacheCreation: false,
  cacheCreationAccounting: "not-reported",
  reportsReasoningOutput: false,
  reportsProviderTotal: false,
  reportsCost: false,
  emitsSubagentEvents: false,
  emitsCompactionEvents: false,
  requiresHookResponse: false,
  deliveryIdentifier: "none",
});

export type ${P}AdapterOptions = {
  readonly id?: string;
  readonly version?: string;
};

/** Experimental ${title} adapter. See docs/providers/${id}.md for the contract. */
export const create${P}Adapter = (options: ${P}AdapterOptions = {}): ProviderAdapter => {
  const id: ProviderId = providerIdSchema.parse(options.id ?? ${C}_PROVIDER_ID);
  const version = options.version ?? ${C}_ADAPTER_VERSION;

  const detect = (input: ProviderDetectionInput): ProviderDetection => {
    const full = ${c}HookPayloadSchema.safeParse(input.payload);
    if (full.success) {
      return providerDetectionSchema.parse({
        providerId: id,
        confidence: "exact",
        reasons: [\`payload matches the ${id} \${full.data.${eventField}} hook shape\`],
        sourceEventName: full.data.${eventField},
      });
    }
    const weak = ${c}WeakShapeSchema.safeParse(input.payload);
    if (weak.success) {
      return providerDetectionSchema.parse({
        providerId: id,
        confidence: "weak",
        reasons: ["payload names a ${id} hook event but required fields are missing or invalid"],
        sourceEventName: weak.data.${eventField},
      });
    }
    return unknownDetection(["payload does not match any ${id} hook shape"]);
  };

  const identify = (input: ProviderIdentityInput, context: ProviderContext): readonly IdentityClaim[] => {
    const parsed = ${c}HookPayloadSchema.safeParse(input.payload);
    if (!parsed.success) {
      return [];
    }
    const payload = parsed.data;
    const sessionId = sessionIdSchema.parse(payload.${sessionField});
    // TODO(scaffold): seed with the payload's own timestamp and a per-callback
    // discriminator (a tool-call or turn id) when the contract has them. The clock
    // is the fallback for a protocol that carries neither.
    const occurredAt = context.clock.now();
    const invocationId = context.ids.newInvocationId({
      providerId: id,
      sessionId,
      sourceEventName: payload.${eventField},
      occurredAt,
    });
    const workspace =
      payload.cwd === undefined
        ? unknownWorkspaceIdentity()
        : deriveWorkspaceIdentity(context.privacy, { kind: "working-directory", absolutePath: payload.cwd });
    return [
      identityClaimSchema.parse({
        source: \`adapter:\${id}\`,
        confidence: input.detection.confidence,
        fields: { sessionId, invocationId, startedAt: occurredAt, workspace },
      }),
    ];
  };

  const parse = (input: ProviderParseInput, context: ProviderContext): ProviderParseResult => {
    const parsed = ${c}HookPayloadSchema.safeParse(input.payload);
    if (!parsed.success) {
      return {
        status: "failed",
        error: createErrorInfo({
          code: "invalid-input",
          phase: "parsing",
          detail: "payload does not match the ${id} hook contract",
        }),
      };
    }
    const factory = createEventFactory({ identity: input.identity, sequenceBase: input.sequenceBase, context });
    switch (parsed.data.${eventField}) {
      case "SessionStart":
        factory.build({ type: "session.start", sessionKind: "unknown" });
        break;
      case "SessionEnd":
        factory.build({ type: "session.end", reason: "unknown" });
        break;
    }
    return { status: "parsed", events: factory.events() };
  };

  const hookResponse = (): ProviderHookResponse => SILENT_HOOK_RESPONSE;

  return {
    id,
    version,
    capabilities: ${C}_CAPABILITIES,
    detect,
    identify,
    deliveryGaps: ${C}_DELIVERY_GAPS,
    parse,
    hookResponse,
  };
};
`,
    [`src/providers/${id}/index.ts`]: `export * from "./payload.js";
export * from "./adapter.js";
export * from "./delivery.js";
export * from "./maturity.js";
`,
    [`tests/providers/${id}/conformance.kit.ts`]: `import { ${C}_HOOK_EVENT_NAMES } from "../../../src/providers/${id}/payload.js";
import { defineConformanceKit, loadContractSamples } from "../conformance/kit.js";

const SECRET = "${id}-secret-do-not-export";

export const ${c}ConformanceKit = defineConformanceKit({
  providerId: "${id}",
  hookEventNames: ${C}_HOOK_EVENT_NAMES,
  alwaysIdentified: [],
  samples: () => loadContractSamples("${id}"),
  // TODO(scaffold): add a contract fixture per event, then delete this.
  uncoveredEvents: { SessionEnd: "scaffold placeholder: no fixture yet" },
  privacyProbe: {
    // TODO(scaffold): use an END edge that carries content (a tool result, a
    // prompt) and put the secret in that content field.
    payload: (sessionId) => ({
      ${eventField}: "SessionEnd",
      ${sessionField}: sessionId,
      cwd: "/workspace/fixture-repo",
      prompt: SECRET,
    }),
    expectedStdout: "",
    secret: SECRET,
  },
});
`,
    [`fixtures/contracts/${id}/session-start.json`]: fixture,
    [`fixtures/contracts/${id}/session-start.provenance.json`]: provenance,
    [`docs/providers/${id}.md`]: `# ${title} hook contract

Status: **experimental** — scaffolded ${today}.

This is the evidence record for the \`${id}\` adapter. Every event and field the
adapter models must cite a primary source here (official documentation or the
provider's source code at a pinned version). Anything that cannot be cited is a
reconstruction and must appear under *Open questions* and in
\`src/providers/${id}/maturity.ts\` as a promotion gate.

## Version observed

TODO: ${title} version, date, and how it was checked.

## How the hook is invoked

TODO: where hook configuration lives, its file format, how \`otel-hook run
--provider ${id}\` is registered, and the stdout / exit-code contract.

## Events

| Provider event | Canonical event | Delivery identity | Source |
| --- | --- | --- | --- |
| TODO | TODO | TODO | TODO |

## Fields

| Field | Type | Used for | Source |
| --- | --- | --- | --- |
| TODO | TODO | TODO | TODO |

## Usage and cost

TODO: whether the payloads carry a model id, token usage (delta or cumulative,
cache read/write split), or cost. Declare only what is shown in capabilities.

## Detection

TODO: what distinguishes this provider's payload from every other registered
provider's, especially Claude Code-compatible protocols. If nothing does, list
the overlap in the kit's \`sharesProtocolWith\` and say so here.

## Open questions

- TODO
`,
  };
};

const checklist = ({ id, title }) => {
  const P = pascal(id);
  const C = constant(id);
  const c = camel(id);
  return `
Next steps (the conformance suite fails until each is done):

  1. Record the evidenced contract in docs/providers/${id}.md, then replace the
     placeholder events in src/providers/${id}/payload.ts and add a contract
     fixture (with provenance) per event under fixtures/contracts/${id}/.
     npm run fixtures:validate -- --fix   # recompute sha256 after review

  2. Register the descriptor in src/providers/defaults.ts (alphabetical by id):
       Object.freeze({
         id: ${C}_PROVIDER_ID,
         maturity: ${C}_PROVIDER_MATURITY,
         title: "${title} (experimental)",
         createAdapter: (): ProviderAdapter => create${P}Adapter(),
         promotionGates: ${C}_PROMOTION_GATES,
       }),

  3. Register the kit in tests/providers/conformance/kits.ts:
       import { ${c}ConformanceKit } from "../${id}/conformance.kit.js";

  4. Decide registration support in src/install/support.ts (supported with a
     planner, or unsupported with the reason) — and scopes.ts if supported.

  5. Export the stable surface from src/providers/adapters.ts and update the
     hand-written provider lists (deliberately explicit, so a new id is a
     reviewed change): tests/public-api.test.ts, tests/providers/defaults.test.ts,
     tests/e2e/cli.test.ts, tests/integration/hook-runtime.test.ts.

  6. Verify:  npm run provider:verify -- ${id}
     Then:    npm run check   (or har env verify <slot> --full)
`;
};

const main = () => {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(`provider:scaffold: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
  const files = templates(options);
  const clashes = Object.keys(files).filter((file) => existsSync(path.join(options.root, file)));
  if (clashes.length > 0) {
    process.stderr.write(`provider:scaffold: refusing to overwrite:\n${clashes.map((f) => `  ${f}`).join("\n")}\n`);
    process.exit(1);
  }
  for (const [file, content] of Object.entries(files)) {
    process.stdout.write(`${options.dryRun ? "would write" : "wrote"} ${file}\n`);
    if (!options.dryRun) {
      mkdirSync(path.dirname(path.join(options.root, file)), { recursive: true });
      writeFileSync(path.join(options.root, file), content, "utf8");
    }
  }
  process.stdout.write(checklist(options));
};

main();
