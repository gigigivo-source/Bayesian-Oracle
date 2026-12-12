// Fail-closed adapter scaffold for OddsBench.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The manifest gives no verified resource path, authentication contract, or response schema.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const oddsBenchSource = createHttpSourceAdapter({
  name: "OddsBench",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
