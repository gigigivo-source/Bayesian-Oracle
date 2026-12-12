// Fail-closed adapter scaffold for KickoffAPI.
// Credential expected when the provider is eventually enabled: KICKOFFAPI_KEY.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The manifest gives a base host but no resource path or response schema.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const kickoffApiSource = createHttpSourceAdapter({
  name: "KickoffAPI",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
