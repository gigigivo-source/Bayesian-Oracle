// Fail-closed adapter scaffold for Open-Meteo.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The forecast endpoint is listed, but MatchStatsQuery has no venue coordinates and weather is not a canonical match-stat field.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const openMeteoSource = createHttpSourceAdapter({
  name: "Open-Meteo",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
