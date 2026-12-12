// Fail-closed adapter scaffold for FDB4.
// Credential expected when the provider is eventually enabled: FDB4_KEY.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The manifest gives a base host but no verified resource path or normalizer contract.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const fdb4Source = createHttpSourceAdapter({
  name: "FDB4",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
