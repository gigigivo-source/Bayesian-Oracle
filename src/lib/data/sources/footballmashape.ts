// Fail-closed adapter scaffold for FootballMashape.
// Credential expected when the provider is eventually enabled: FOOTBALL_DATA_MASHAPE_KEY.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The manifest gives a host but no verified resource path, API host contract, or response schema.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const footballMashapeSource = createHttpSourceAdapter({
  name: "FootballMashape",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
