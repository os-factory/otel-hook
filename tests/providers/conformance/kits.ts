/**
 * Every provider's conformance kit, one line per provider.
 *
 * Adding a provider adapter means adding its kit here. The conformance suite
 * fails for any id in `PROVIDER_DESCRIPTORS` without a kit, and for any kit
 * whose id is not a registered provider.
 */
import { antigravityConformanceKit } from "../antigravity/conformance.kit.js";
import { claudeCodeConformanceKit } from "../claude/conformance.kit.js";
import { codexConformanceKit } from "../codex/conformance.kit.js";
import { cursorConformanceKit } from "../cursor/conformance.kit.js";
import { geminiCliConformanceKit } from "../gemini/conformance.kit.js";
import { githubCopilotConformanceKit } from "../github-copilot/conformance.kit.js";
import { opencodeConformanceKit } from "../opencode/conformance.kit.js";
import type { ProviderConformanceKit } from "./kit.js";

export const CONFORMANCE_KITS: readonly ProviderConformanceKit[] = Object.freeze([
  antigravityConformanceKit,
  claudeCodeConformanceKit,
  codexConformanceKit,
  cursorConformanceKit,
  geminiCliConformanceKit,
  githubCopilotConformanceKit,
  opencodeConformanceKit,
]);

export const findConformanceKit = (providerId: string): ProviderConformanceKit => {
  const kit = CONFORMANCE_KITS.find((entry) => entry.providerId === providerId);
  if (kit === undefined) {
    throw new Error(`no conformance kit for provider "${providerId}"`);
  }
  return kit;
};
