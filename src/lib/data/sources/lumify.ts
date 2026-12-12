// Fail-closed adapter scaffold for Lumify.
// Credential expected when the provider is eventually enabled: LUMIFY_KEY.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// Betting splits are not canonical match statistics; no verified endpoint or payload contract is supplied.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const lumifySource = createHttpSourceAdapter({
  name: "Lumify",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
