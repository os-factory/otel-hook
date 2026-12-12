#!/usr/bin/env bash
# Provider factory gate: every registered provider adapter passes the shared
# conformance suite (tests/providers/conformance.test.ts) — detection, attribution,
# privacy, delivery identity, determinism, and hook-response checks driven by each
# provider's conformance kit. Set PROVIDER=<id> to check one provider.
set -euo pipefail

AGENT_ID="${1:?Usage: provider-conformance.sh <agent-id>}"
export CONFORMANCE_PROVIDER="${PROVIDER:-}"

"${NPX_BIN:-npx}" vitest run tests/providers/conformance.test.ts
echo "provider-conformance: ${CONFORMANCE_PROVIDER:-every provider} conforms (slot $AGENT_ID)."
