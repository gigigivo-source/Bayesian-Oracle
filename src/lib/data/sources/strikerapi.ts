// Fail-closed adapter scaffold for StrikerAPI.
// Credential expected when the provider is eventually enabled: STRIKERAPI_KEY.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The manifest gives a base host but no resource path, match-ID resolution, or response schema.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const strikerApiSource = createHttpSourceAdapter({
  name: "StrikerAPI",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
