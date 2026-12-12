// Fail-closed adapter scaffold for FotMob.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// Public/undocumented REST surface; the manifest does not give a match endpoint or response contract.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const fotmobSource = createHttpSourceAdapter({
  name: "FotMob",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
