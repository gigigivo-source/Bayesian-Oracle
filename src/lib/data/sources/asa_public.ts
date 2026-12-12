// Fail-closed adapter scaffold for ASA Public.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The host is listed, but no verified endpoint, competition mapping, or response schema is supplied.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const asaPublicSource = createHttpSourceAdapter({
  name: "ASA Public",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
