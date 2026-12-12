// Types for the OpenCode bridge plugin. The envelope contract itself is
// `otel-hook/opencode` v1, defined in src/providers/opencode/payload.ts.

export declare const BRIDGE_ID: "otel-hook/opencode";
export declare const BRIDGE_VERSION: 1;

export type BridgeEnvelope = Record<string, unknown> & {
  readonly bridge: "otel-hook/opencode";
  readonly bridgeVersion: 1;
  readonly event: string;
  readonly sessionID: string;
  readonly occurredAt: number;
};

export type BridgeSend = (envelope: BridgeEnvelope) => void;
export type BridgeOptions = { readonly send?: BridgeSend; readonly now?: () => number };

/** Default transport: one `otel-hook run` per envelope, fire-and-forget. */
export declare const createCommandSender: (command: string) => BridgeSend;
/** OpenCode V1 hooks for a plugin input. */
export declare const createV1Hooks: (input: unknown, options?: BridgeOptions) => Record<string, (...args: never[]) => Promise<void>>;
/** OpenCode V2 setup; resolves to the cleanup function. */
export declare const setupV2: (ctx: unknown, options?: BridgeOptions) => Promise<() => void>;

declare const plugin: {
  readonly id: string;
  readonly server: (input: unknown) => Promise<Record<string, unknown>>;
  readonly setup: (ctx: unknown) => Promise<(() => void) | undefined>;
};
export default plugin;
