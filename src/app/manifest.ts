import type { MetadataRoute } from "next";

/**
 * Web App Manifest — what makes this installable rather than just bookmarked.
 *
 * Served by Next as `/manifest.webmanifest` with the correct
 * `application/manifest+json` content type. That content type is load-bearing:
 * a manifest served as `text/plain` is ignored by Chrome, and the install
 * prompt is suppressed with no visible error.
 *
 * Installability is a conjunction, not a checklist you can partially satisfy —
 * all of the following must hold or nothing happens:
 *
 *   1. HTTPS .................. satisfied for the phone running Termux, because
 *                              http://localhost is treated as a secure context
 *                              on the device that is itself the server.
 *   2. name / short_name ...... both present below.
 *   3. start_url in scope ..... "/", scope "/".
 *   4. 192px AND 512px icons .. both present, both real PNGs.
 *   5. display standalone ..... plus display_override for newer Chromium.
 *   6. A service worker with a fetch handler — this is in `public/sw.js`.
 *                              A manifest alone does NOT make the app
 *                              installable; this is the most common silent
 *                              failure and the reason a hand-rolled PWA so
 *                              often "doesn't work".
 *
 * `theme_color` is the app's actual page background (#0A0C10, from tokens.ts),
 * so the Android status bar blends into the header instead of banding against
 * it. `background_color` matches to avoid a white flash on cold launch.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "V4 Predictor — Matchweek Commander",
    short_name: "V4 Predictor",
    description:
      "Premier League matchweek slate with V4 engine picks, tier badges, and per-fixture overrides.",
    start_url: "/v4-predictor",
    scope: "/",
    display: "standalone",
    display_override: ["standalone", "minimal-ui"],
    // Not locked to portrait: the analytics view is table-first and would be
    // crippled if rotation were forbidden.
    orientation: "any",
    background_color: "#0A0C10",
    theme_color: "#0A0C10",
    lang: "en-GB",
    dir: "ltr",
    categories: ["sports", "productivity"],
    icons: [
      {
        src: "/icons/icon-192.png",
        sizes: "192x192",
        type: "image/png",
        purpose: "any",
      },
      {
        src: "/icons/icon-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "any",
      },
      {
        // Separate artwork, not the same file re-declared: scaled to 78% so it
        // survives Android's circular/squircle crop without clipping the mark.
        src: "/icons/maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
    shortcuts: [
      {
        name: "Command Slate",
        short_name: "Slate",
        description: "The current matchweek, one card per fixture",
        url: "/v4-predictor",
      },
      {
        name: "Pro Analytics",
        short_name: "Analytics",
        description: "Full table with confidence and form",
        url: "/v4-predictor/analytics",
      },
    ],
  };
}
