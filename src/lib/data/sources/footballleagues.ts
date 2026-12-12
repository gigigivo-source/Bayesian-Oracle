// Fail-closed adapter scaffold for FootballLeagues.
// Credential expected when the provider is eventually enabled: FOOTBALLLEAGUES_KEY.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The manifest gives a base host but no resource path or response schema.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const footballLeaguesSource = createHttpSourceAdapter({
  name: "FootballLeagues",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
