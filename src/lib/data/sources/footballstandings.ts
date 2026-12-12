// Fail-closed adapter scaffold for FootballStandings.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The manifest says ESPN-based, but standings are not canonical match statistics and no endpoint/normalizer contract is supplied.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const footballStandingsSource = createHttpSourceAdapter({
  name: "FootballStandings",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
