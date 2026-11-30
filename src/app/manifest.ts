import type { MetadataRoute } from "next";

/**
 * Web App Manifest — for the whole platform, not one route.
 *
 * `/` is the app hub: a header, the league chips, and the match grid. Every
 * feature (`/v4-predictor`, `/arbitrage`, `/performance`, …) is reached from
 * there, so the installed icon opens the platform, and the features are one tap
 * deeper exactly as they are in the browser.
 *
 * Served by Next as `/manifest.webmanifest` with the correct
 * `application/manifest+json` content type. That content type is load-bearing:
 * a manifest served as `text/plain` is ignored by Chrome and the install prompt
 * is suppressed with no visible error.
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
 * `theme_color` is the platform body background (#05070d, matching
 * `layout.tsx`), not the predictor's page colour — the installed shell is the
 * whole app and the status bar must blend with the hub it launches into.
 */
export default function manifest(): MetadataRoute.Manifest {
  return {
    id: "/",
    name: "ĞIGI GIVØ — Bayesian Oracle",
    // 12 chars exactly: the Android launcher truncates beyond that, and
    // "Bayesian Oracle" (15) would render as "Bayesian Ora…". The full
    // platform name stays in `name`, which is what install prompts display.
    short_name: "Bayes Oracle",
    description:
      "Probabilistic dependency-graph engine for football markets. Value bets, correct scores, arbitrage, and matchweek predictions from real data — no simulation.",
    start_url: "/",
    scope: "/",
    display: "standalone",
    display_override: ["standalone", "minimal-ui"],
    // Not locked to portrait: the analytics and performance tables are
    // table-first and would be crippled if rotation were forbidden.
    orientation: "any",
    background_color: "#05070d",
    theme_color: "#05070d",
    lang: "en-GB",
    dir: "ltr",
    categories: ["sports", "productivity", "utilities"],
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
        // The brand mark is a full-bleed amber field, so it is already
        // mask-safe: the diamond sits inside Android's 40% radius circle with
        // room to spare, which was verified by compositing the crop mask.
        src: "/icons/maskable-512.png",
        sizes: "512x512",
        type: "image/png",
        purpose: "maskable",
      },
    ],
    // Long-press the home-screen icon to jump straight into a feature.
    shortcuts: [
      {
        name: "Matchweek Commander",
        short_name: "Predictor",
        description: "V4 slate for the current matchweek",
        url: "/v4-predictor",
      },
      {
        name: "Value Accumulator",
        short_name: "Value",
        description: "Oracle edge over the bookmaker",
        url: "/value-accumulator",
      },
      {
        name: "Performance",
        short_name: "Record",
        description: "Verified prediction record",
        url: "/performance",
      },
    ],
  };
}
