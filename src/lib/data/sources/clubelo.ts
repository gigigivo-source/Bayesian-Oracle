// Fail-closed adapter scaffold for ClubElo.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The team-rating endpoint is listed, but team Elo has no field in the canonical match-stat contract and must not be converted into goals/xG.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const clubEloSource = createHttpSourceAdapter({
  name: "ClubElo",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
