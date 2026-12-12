// Fail-closed adapter scaffold for SofaScoreExtra.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The event-xG path is listed, but the fixture ID is not guaranteed to be SofaScore-native and the response schema is unverified.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const sofascoreExtraSource = createHttpSourceAdapter({
  name: "SofaScoreExtra",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
