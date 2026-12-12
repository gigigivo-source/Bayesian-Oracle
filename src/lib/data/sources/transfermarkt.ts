// Fail-closed adapter scaffold for Transfermarkt.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The wrapper host is listed without a resource path/response schema; injury data is not a canonical match-stat field.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const transfermarktSource = createHttpSourceAdapter({
  name: "Transfermarkt",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
