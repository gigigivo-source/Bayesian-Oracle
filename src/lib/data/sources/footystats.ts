// Fail-closed adapter scaffold for FootyStats.
// Credential expected when the provider is eventually enabled: FOOTYSTATS_KEY.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The manifest gives a base host but no verified resource path, match-ID mapping, or response schema.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const footyStatsSource = createHttpSourceAdapter({
  name: "FootyStats",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
