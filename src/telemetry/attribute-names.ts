/**
 * Names of the attributes and metric instruments otel-hook writes on its logs,
 * spans and metric points (docs/canonical-log-mapping.md,
 * docs/session-context.md).
 *
 * Deliberately import-free: published as `@osfactory/otel-hook/semconv` so a
 * consumer reading the records can match on them without installing the
 * OpenTelemetry SDK. The modules that write these attributes import them from
 * here, so the published names cannot drift from the emitted ones.
 */

/**
 * W3C hex identity attributes on every log and span.
 *
 * Mission Control (and any consumer that decodes OTLP protobuf with a JSON
 * `toObject` that stringifies bytes as UTF-8) cannot recover a usable id from
 * the protobuf `trace_id` / `span_id` fields. These attributes are already hex
 * in the OpenTelemetry JS API; they are copied onto the attribute map so a
 * consumer never has to stringify binary ids.
 */
export const ATTR_TRACE_ID = "trace_id";
export const ATTR_SPAN_ID = "span_id";
export const ATTR_PARENT_SPAN_ID = "parent_span_id";

/**
 * OpenTelemetry `session.id`: the externally supplied session key when the
 * resource carries one, otherwise the provider session id.
 */
export const ATTR_SESSION_ID = "session.id";
/** Provider session id, kept when `session.id` is an externally supplied key. */
export const ATTR_OTELHOOK_SESSION_ID = "otelhook.session.id";
/** Same provider session id under the gen_ai conversation attribute. */
export const ATTR_GEN_AI_CONVERSATION_ID = "gen_ai.conversation.id";

/**
 * Resource attributes a launcher may set to supply the session key, in
 * preference order: the OpenTelemetry semantic-convention `session.id`, then the
 * legacy `har.session_key` that earlier launchers still send.
 */
export const EXTERNAL_SESSION_KEY_ATTRIBUTES: readonly string[] = Object.freeze([
  ATTR_SESSION_ID,
  "har.session_key",
]);

export const ATTR_OTELHOOK_INVOCATION_ID = "otelhook.invocation.id";
export const ATTR_OTELHOOK_PROVIDER_ID = "otelhook.provider.id";
export const ATTR_OTELHOOK_PROVIDER_VERSION = "otelhook.provider.version";
/** Salted handle of the session's workspace; never a path. */
export const ATTR_OTELHOOK_WORKSPACE_ID = "otelhook.workspace.id";

/**
 * The provider's own subagent id (Claude Code `agent_id`), on every record of an
 * event emitted inside a subagent. Same class as `session.id`: a provider-minted
 * opaque identifier, exported verbatim so a consumer can join it to the
 * provider's own per-subagent records.
 */
export const ATTR_OTELHOOK_SUBAGENT_ID = "otelhook.subagent.id";
/** The subagent type (Claude Code `agent_type`) a subagent's generation belongs to. */
export const ATTR_OTELHOOK_SUBAGENT_TYPE = "otelhook.subagent.type";
/** The provider's prompt id (Claude Code `prompt_id`) a generation belongs to. */
export const ATTR_OTELHOOK_PROMPT_ID = "otelhook.prompt.id";

/**
 * Worktree an event targeted (ADR 0008): the one a tool call touched, or the one
 * a session runs in on its start and prompts. Branch under the OTel VCS
 * attribute; the worktree root, and its repository's main worktree root, only
 * as salted `git-root` handles.
 */
export const ATTR_VCS_REF_HEAD_NAME = "vcs.ref.head.name";
export const ATTR_OTELHOOK_TARGET_WORKSPACE_ID = "otelhook.target.workspace.id";
export const ATTR_OTELHOOK_TARGET_SOURCE = "otelhook.target.source";
export const ATTR_OTELHOOK_TARGET_REPOSITORY_ID = "otelhook.target.repository.id";
export const ATTR_OTELHOOK_TARGET_WORKTREE_KIND = "otelhook.target.worktree.kind";

/** OpenTelemetry VCS attribute a record's repository is read from. */
export const ATTR_VCS_REPOSITORY_URL_FULL = "vcs.repository.url.full";

/**
 * Which source supplied a record's work attributes: `tool-target`,
 * `session-home`, `session-context`, `resource` or `none` (and, reserved for
 * per-request resolution, `request-tools`, `agent-place`, `parent`).
 */
export const ATTR_OTELHOOK_ATTRIBUTION_SOURCE = "otelhook.attribution.source";

/** The `factory.*` attribute whose presence makes a context *declare work*. */
export const ATTR_FACTORY_ATTEMPT_ID = "factory.attempt.id";

/** Whether `gen_ai.usage.*` on this record is a delta or a running total. */
export const ATTR_OTELHOOK_USAGE_TEMPORALITY = "otelhook.usage.temporality";
/** True when a generation's usage covers only part of it; see `generation.end.usagePartial`. */
export const ATTR_OTELHOOK_USAGE_PARTIAL = "otelhook.usage.partial";
/** One-hour subset of gen_ai.usage.cache_creation.input_tokens. */
export const ATTR_OTELHOOK_CACHE_CREATION_1H_INPUT_TOKENS = "otelhook.usage.cache_creation.ephemeral_1h.input_tokens";

/** Hook-derived metric instruments (issue #69). */
export const METRIC_TOKEN_USAGE = "gen_ai.client.token.usage";
export const METRIC_OPERATION_DURATION = "gen_ai.client.operation.duration";
export const METRIC_SESSIONS = "otelhook.sessions";
export const METRIC_TOOL_CALLS = "otelhook.tool.calls";
export const METRIC_COST_USAGE = "otelhook.cost.usage";

/** Metric point attributes. */
export const ATTR_GEN_AI_TOKEN_TYPE = "gen_ai.token.type";
export const ATTR_GEN_AI_PROVIDER_NAME = "gen_ai.provider.name";
