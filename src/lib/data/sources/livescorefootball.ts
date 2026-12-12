// Fail-closed adapter scaffold for livescoreFootball.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The manifest describes tournament live scores but gives no verified resource path or stat payload.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const livescoreFootballSource = createHttpSourceAdapter({
  name: "livescoreFootball",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
