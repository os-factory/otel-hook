import { describe, expect, it } from "vitest";

import * as library from "../src/index.js";
import * as config from "../src/config/index.js";
import * as model from "../src/model/index.js";
import * as providers from "../src/providers/index.js";
import * as testing from "../src/testing/index.js";
import * as diagnostics from "../src/public/diagnostics.js";
import * as lifecycle from "../src/public/lifecycle.js";
import * as semconv from "../src/public/semconv.js";
import * as state from "../src/public/state.js";
import * as telemetry from "../src/public/telemetry.js";
import * as install from "../src/install/index.js";
import * as integration from "../src/integration/index.js";

describe("public surface", () => {
  it("exports the contract provider agents build against", () => {
    for (const name of [
      "CANONICAL_SCHEMA_VERSION",
      "canonicalEventSchema",
      "canonicalUsageSchema",
      "normalizeUsage",
      "cumulativeToDelta",
      "invocationIdentitySchema",
      "resolveInvocationIdentity",
      "workspaceIdentitySchema",
      "deriveWorkspaceIdentity",
      "extensionsSchema",
      "contentFactSchema",
      "createPrivacyService",
      "createProviderRegistry",
      "createEventFactory",
      "createOtelHook",
      "resolveConfig",
      "parseEnvironmentConfig",
      // Custom OTLP resource attributes: typed, bounded, and parseable from
      // the standard environment variable.
      "resourceAttributesSchema",
      "parseResourceAttributesValue",
      "checkResourceAttributeKey",
      "sanitizeResourceAttributes",
      "describeResourceAttributeNames",
      "RESERVED_RESOURCE_ATTRIBUTE_KEYS",
      "MAX_RESOURCE_ATTRIBUTES",
      "ERROR_TAXONOMY",
      "createErrorInfo",
      "OtelHookError",
      "createDeterministicIdGenerator",
      "createInMemoryStateStore",
      "createRecordingTelemetrySink",
      "SILENT_HOOK_RESPONSE",
      "VERSION",
      // Provider adapters and the default registry factory.
      "createClaudeCodeAdapter",
      // The harness half of the Claude Code usage contract (issue #64).
      "attachClaudeTranscriptTurn",
      "readClaudeTranscriptTurn",
      "readClaudeTranscriptRange",
      "createClaudeTranscriptUsageEnricher",
      // Session context (docs/session-context.md): the directory reader and the
      // pure pieces a host can reuse.
      "createDirectorySessionContextReader",
      "parseSessionContextFile",
      "segmentInForce",
      "stampSessionContext",
      "SESSION_CONTEXT_AGENT_TOOLS",
      "createCursorAdapter",
      "createCodexAdapter",
      "createGeminiCliAdapter",
      "createAntigravityAdapter",
      "createOpencodeAdapter",
      "createGithubCopilotAdapter",
      "createDefaultProviderRegistry",
      "describeProviderCatalog",
      "PROVIDER_DESCRIPTORS",
      // Lifecycle, state, telemetry, diagnostics, and the integration runtime.
      "createCallbackDeduplicator",
      "createSpanCorrelator",
      "createUsageAccumulator",
      "createLifecycleJanitor",
      "createFilesystemStateStore",
      "createFileDurableSpool",
      "createOtlpTraceSink",
      "canonicalEventsToReadableSpans",
      // The logs signal: its versioned mapping, its sink, its own retry queue, and
      // the fanout that keeps both signals correlating to the same spans.
      "canonicalEventsToLogRecords",
      "canonicalEventTraceIdentities",
      "createFileDurableLogSpool",
      "createOtlpLogSink",
      "createSignalFanout",
      "shareCorrelationPerBatch",
      "describeLogsDeliverability",
      "logSignalOf",
      "logSignalsForLifecycleEvents",
      "LOG_MAPPING_VERSION",
      "LOG_SIGNALS",
      "NO_LOG_CONTENT",
      // Cross-process span correlation: the pure classifiers a host needs to
      // write its own resolver, plus the record version its state carries.
      "spanScopeRefOf",
      "parentScopeRefOf",
      "startOnlySpanAttributes",
      "MAX_RECOVERED_START_ATTRIBUTES",
      "SPAN_RECORD_VERSION",
      // Multiple export destinations (#54): the config contract, `env:` header
      // references, spool bounds, and the per-destination fanout. All additive.
      "exportDestinationSchema",
      "exportDestinationsSchema",
      "spoolPolicySchema",
      "DEFAULT_SPOOL_POLICY",
      "DEFAULT_DESTINATION_NAME",
      "resolveExportDestinations",
      "resolveDestinationHeaders",
      "describeExportDestinations",
      "createExportDestinationSinks",
      "createDestinationFanout",
      "isPermanentExportFailure",
      "createHealthTracker",
      "summarizeHealth",
      "createHookRuntime",
      "planProviderRegistration",
    ]) {
      expect(library, name).toHaveProperty(name);
    }
  });

  it("keeps the model and provider entry points importable on their own", () => {
    expect(model.CANONICAL_SCHEMA_VERSION).toBe(1);
    expect(providers.BUILT_IN_PROVIDERS).toEqual([]);
    expect(typeof testing.createTestHook).toBe("function");
  });

  it("keeps resource attributes typed exporter policy, distinct from consumer attributes", () => {
    // Two separate contracts with no shared name: one describes the emitting
    // deployment (configuration), the other one invocation (identity).
    expect(typeof config.resourceAttributesSchema.parse).toBe("function");
    expect(library.DEFAULT_CONFIG.exporter.resourceAttributes).toEqual({});
    expect(library.otelHookConfigPatchSchema.safeParse({
      exporter: { consumerAttributes: { tenant: "acme" } },
    }).success).toBe(false);
    expect(
      library.invocationIdentitySchema.unwrap().shape.consumerAttributes,
    ).not.toBe(config.resourceAttributesSchema);
    expect(Object.keys(library.exporterPolicySchema.shape)).not.toContain("consumerAttributes");
  });

  it("exposes every curated subpath with its own entry point", () => {
    expect(typeof lifecycle.createLifecycleJanitor).toBe("function");
    expect(typeof state.createFilesystemStateStore).toBe("function");
    expect(typeof telemetry.createOtlpTraceSink).toBe("function");
    expect(typeof telemetry.createOtlpLogSink).toBe("function");
    expect(typeof diagnostics.summarizeHealth).toBe("function");
    expect(typeof integration.createHookRuntime).toBe("function");
    expect(typeof install.planProviderRegistration).toBe("function");
  });

  it("publishes the record attribute names on a dependency-free subpath", () => {
    expect(semconv.ATTR_OTELHOOK_WORKSPACE_ID).toBe("otelhook.workspace.id");
    expect(semconv.ATTR_OTELHOOK_TARGET_WORKSPACE_ID).toBe("otelhook.target.workspace.id");
    expect(semconv.ATTR_OTELHOOK_TARGET_SOURCE).toBe("otelhook.target.source");
    expect(semconv.ATTR_OTELHOOK_TARGET_REPOSITORY_ID).toBe("otelhook.target.repository.id");
    expect(semconv.ATTR_OTELHOOK_TARGET_WORKTREE_KIND).toBe("otelhook.target.worktree.kind");
    expect(semconv.ATTR_VCS_REF_HEAD_NAME).toBe("vcs.ref.head.name");
    expect(semconv.ATTR_VCS_REPOSITORY_URL_FULL).toBe("vcs.repository.url.full");
    expect(semconv.ATTR_SESSION_ID).toBe("session.id");
    expect(semconv.EXTERNAL_SESSION_KEY_ATTRIBUTES).toEqual(["session.id", "har.session_key"]);
    expect(semconv.ATTR_OTELHOOK_ATTRIBUTION_SOURCE).toBe("otelhook.attribution.source");
    expect(semconv.ATTR_FACTORY_ATTEMPT_ID).toBe("factory.attempt.id");
    expect(semconv.ATTR_OTELHOOK_PROMPT_ID).toBe("otelhook.prompt.id");
    expect(semconv.ATTR_OTELHOOK_SUBAGENT_TYPE).toBe("otelhook.subagent.type");
    expect(semconv.ATTR_OTELHOOK_USAGE_PARTIAL).toBe("otelhook.usage.partial");
    expect(semconv.METRIC_TOKEN_USAGE).toBe("gen_ai.client.token.usage");
    expect(semconv.ATTR_GEN_AI_TOKEN_TYPE).toBe("gen_ai.token.type");
    // One binding: the semconv entry, the root and the modules that write the
    // attributes all name the same constant, so they cannot drift apart.
    expect(library.ATTR_OTELHOOK_TARGET_REPOSITORY_ID).toBe(semconv.ATTR_OTELHOOK_TARGET_REPOSITORY_ID);
    expect(config.ATTR_VCS_REPOSITORY_URL_FULL).toBe(semconv.ATTR_VCS_REPOSITORY_URL_FULL);
    expect(library.ATTR_FACTORY_ATTEMPT_ID).toBe(semconv.ATTR_FACTORY_ATTEMPT_ID);
    for (const name of ["METRIC_TOKEN_USAGE", "METRIC_OPERATION_DURATION", "METRIC_SESSIONS", "METRIC_TOOL_CALLS", "METRIC_COST_USAGE"] as const) {
      expect(telemetry[name], name).toBe(semconv[name]);
    }
  });

  it("versions the canonical log mapping and freezes its signal vocabulary", () => {
    // Consumers pin the version; a change to what an existing attribute or signal
    // *means* has to bump it.
    expect(telemetry.LOG_MAPPING_VERSION).toBe(1);
    expect(telemetry.LOG_SIGNALS).toContain("mcp");
    expect(telemetry.LOG_SIGNALS).toContain("shell");
    expect(telemetry.LOG_SIGNALS).toContain("file-operation");
    expect(Object.isFrozen(library.NO_LOG_CONTENT)).toBe(true);
    // The default content policy is the disabled one, in the exported constant too.
    expect(library.NO_LOG_CONTENT).toEqual({ includeContent: false, allowRawContent: false });
  });

  it("declares log-signal coverage for every registered adapter, derived from its lifecycle events", () => {
    // Derived from the one declaration an adapter already makes, so a provider
    // cannot ship a stale second list — and a consumer can tell "this provider
    // reports no tool output" from "nobody updated the declaration".
    for (const entry of providers.describeProviderCatalog()) {
      const signals = telemetry.logSignalsForLifecycleEvents(
        entry.lifecycleEvents as readonly model.CanonicalEventType[],
      );
      expect(new Set(signals).size, entry.id).toBe(signals.length);
      for (const signal of signals) {
        expect(telemetry.LOG_SIGNALS, entry.id).toContain(signal);
      }
    }
  });

  it("keeps log-record assembly out of the curated subpath, as span assembly is", () => {
    // Publishing it would freeze the spool's on-disk record layout and give hosts a
    // way around the canonical-event boundary.
    expect(telemetry).not.toHaveProperty("assembleReadableSpan");
    for (const name of ["validateLogSpoolBatch", "validateSpoolBatch", "createSpoolQueue"]) {
      expect(telemetry, name).not.toHaveProperty(name);
      expect(library, name).not.toHaveProperty(name);
    }
  });

  it("registers every provider, keeping the experimental ones visibly labelled", () => {
    const catalog = providers.describeProviderCatalog();
    expect(catalog.map((entry) => entry.id)).toEqual([
      "antigravity",
      "claude-code",
      "codex",
      "cursor",
      "gemini-cli",
      "github-copilot",
      "opencode",
    ]);
    expect(
      catalog.filter((entry) => entry.maturity === "experimental").map((entry) => entry.id),
    ).toEqual(["antigravity", "github-copilot", "opencode"]);
  });

  it("keeps unstable internals out of the curated subpaths", () => {
    // On-disk key derivation and span re-assembly are how the layers are built,
    // not contracts a host may pin: publishing them would freeze the state
    // layout and give hosts a way around the canonical-event boundary.
    for (const name of ["keyDigest", "sanitizeSegment", "namespaceSegments", "createAsyncLock"]) {
      expect(state, name).not.toHaveProperty(name);
      expect(library, name).not.toHaveProperty(name);
    }
    for (const name of ["spanKey", "dedupKey", "rollupUsageKey", "LIFECYCLE_PREFIX"]) {
      expect(lifecycle, name).not.toHaveProperty(name);
      expect(library, name).not.toHaveProperty(name);
    }
    expect(telemetry).not.toHaveProperty("assembleReadableSpan");
    expect(library).not.toHaveProperty("assembleReadableSpan");
  });

  it("keeps the correlation contract usable without the state layout", () => {
    // A host can classify its own events and build a resolver...
    const event = model.parseCanonicalEvent({
      schemaVersion: model.CANONICAL_SCHEMA_VERSION,
      eventId: "e1",
      invocationId: "inv_1",
      sessionId: "ses_1",
      sequence: 0,
      occurredAt: 1_000,
      provenance: testing.createTestProvenance(),
      workspace: model.unknownWorkspaceIdentity(),
      extensions: {},
      type: "tool.start",
      toolCallId: "call_1",
      toolName: "read_file",
      toolKind: "read",
      generationId: "gen_1",
    });
    expect(telemetry.spanScopeRefOf(event)).toEqual({ family: "tool", scopeKey: "call_1" });
    expect(telemetry.parentScopeRefOf(event)).toEqual({ family: "generation", scopeKey: "gen_1" });
    expect(telemetry.startOnlySpanAttributes(event)).toMatchObject({
      "otelhook.tool.kind": "read",
    });

    // ...without being handed the on-disk key space that carries it.
    expect(lifecycle).not.toHaveProperty("spanKey");
    expect(library).not.toHaveProperty("spanKey");
  });

  it("exposes no mutable module-level identity, session, tracer, or workspace", () => {
    const suspicious = /^(current|active|global|shared|default)?(identity|session|tracer|workspace|invocation)/i;
    const offenders = Object.entries(library).filter(([name, value]) => {
      if (!suspicious.test(name)) {
        return false;
      }
      // Schemas, patterns, and frozen tables are fine; a live mutable value is not.
      return (
        typeof value === "object" &&
        value !== null &&
        !("parse" in value) &&
        !(value instanceof RegExp) &&
        !Object.isFrozen(value)
      );
    });
    expect(offenders.map(([name]) => name)).toEqual([]);
  });

  it("freezes the shared constant tables it does export", () => {
    expect(Object.isFrozen(library.ERROR_TAXONOMY)).toBe(true);
    expect(Object.isFrozen(library.DEFAULT_CONFIG)).toBe(true);
    expect(Object.isFrozen(library.DEFAULT_PRIVACY_POLICY)).toBe(true);
    expect(Object.isFrozen(library.DETECTION_CONFIDENCE_RANK)).toBe(true);
    expect(Object.isFrozen(library.EMPTY_DELTA_USAGE)).toBe(true);
    expect(Object.isFrozen(library.SILENT_HOOK_RESPONSE)).toBe(true);
    expect(Object.isFrozen(library.RESERVED_RESOURCE_ATTRIBUTE_KEYS)).toBe(true);
    expect(Object.isFrozen(library.EMPTY_RESOURCE_ATTRIBUTES)).toBe(true);
    expect(Object.isFrozen(library.DEFAULT_SPOOL_POLICY)).toBe(true);
  });

  it("describes every error code with a severity and a failure posture", () => {
    for (const [code, descriptor] of Object.entries(library.ERROR_TAXONOMY)) {
      expect(descriptor.code, code).toBe(code);
      expect(["warning", "error"]).toContain(descriptor.severity);
      expect(["fail-open", "fail-closed-attribution"]).toContain(descriptor.posture);
      expect(descriptor.summary.length).toBeGreaterThan(0);
    }
  });

  it("never puts a thrown message into an error info", () => {
    const info = library.errorInfoFromThrown(new TypeError("secret prompt text in message"), {
      phase: "parsing",
    });
    expect(info.code).toBe("internal-error");
    expect(JSON.stringify(info)).not.toContain("secret prompt text");
    expect(info.details?.["error.name"]).toBe("TypeError");
    expect(info.details?.["error.has_message"]).toBe(true);
  });

  it("preserves a typed OtelHookError through the containment helper", () => {
    const original = library.OtelHookError.of({ code: "usage-invalid", phase: "normalization" });
    expect(library.errorInfoFromThrown(original, { phase: "export" })).toEqual(original.info);
    expect(library.isOtelHookError(original)).toBe(true);
    expect(library.isOtelHookError(new Error("plain"))).toBe(false);
  });
});
