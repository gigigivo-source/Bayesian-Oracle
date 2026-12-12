// Fail-closed adapter scaffold for PlayerElo.
// Credential expected when the provider is eventually enabled: PLAYERELO_KEY.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// No verifiable provider endpoint or canonical team-stat response is documented.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const playerEloSource = createHttpSourceAdapter({
  name: "PlayerElo",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
