// Fail-closed adapter scaffold for FootballVideos.
// TODO: verify endpoint - see docs/DATA_SOURCES.md
// The listed videos.example.com host is a placeholder domain, and video embeds are not canonical match statistics.
// No canonical fields are advertised until a real endpoint and normalizer are verified.

import { createHttpSourceAdapter } from "./types";

export const footballVideosSource = createHttpSourceAdapter({
  name: "FootballVideos",
  capabilities: [],
  available: () => false,
  normalize: () => null,
});
