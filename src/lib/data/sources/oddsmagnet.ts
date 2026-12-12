// Fail-closed adapter scaffold for Oddsmagnet.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// Odds are handled by the separate Market Wing; the manifest does not define a canonical-stat endpoint or payload.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const oddsmagnetSource = createHttpSourceAdapter({
  name: "Oddsmagnet",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
