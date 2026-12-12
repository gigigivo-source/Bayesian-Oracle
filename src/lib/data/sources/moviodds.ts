// Fail-closed adapter scaffold for MoviOdds.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// Odds are handled by the separate Market Wing; the manifest does not define a canonical-stat endpoint or payload.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const moviOddsSource = createHttpSourceAdapter({
  name: "MoviOdds",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
