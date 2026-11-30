# Gigi Givo — Platform Defect Report

**Scope:** everything except `v4-predictor`. 19 routes, 57 API endpoints, global shell, PWA, mobile.
**Method:** `next build --webpack` (exit 0), production server, every page and API endpoint probed over HTTP, source audited for layout/theme/nav.
**Date:** 2026-11-30 · commit `ee38edc`
**No fix code written**, per instruction.

---

## Headline

The app **builds, starts, and every page returns HTTP 200**. Nothing crashes and there are **no 404s anywhere**.

But that 200 is misleading. **The entire home hub is fed by one dead upstream** — ESPN. The parts of the app wired to ESPN return empty, and the app reports that as "no data" rather than "source down". A second, working source (openfootball) serves 132 fixtures and is only partly wired in.

Net: the shell is healthy, the data layer is about 40% dead, and the theme is applied inconsistently across roughly a third of the surface.

---

## CRITICAL

None. No crashes, no 404s on any main-nav destination, no global layout failure. All 16 pages returned 200 and rendered their shell.

*(Recording this explicitly because "no criticals" is a real finding, not an absence of looking.)*

---

## MAJOR

### M1 — Home hub is empty: `/api/top` returns 20 leagues, all zero fixtures
The home page's primary tab ("Top Matches") has **no content**. `/api/top` returns 20 featured league blocks with `fixtures=0, upcoming=0, results=0`, plus `liveCount: 0`.

Cause: `/api/top` is built entirely on `fetchScoreboard()` from `@/lib/espn`, and every call is wrapped in `.catch(() => [] as FixtureLite[])`. When ESPN is unreachable, each league silently becomes an empty array and the endpoint returns `200` with a hollow payload.

**The `.catch` is what makes this a defect rather than an outage**: a dead upstream is indistinguishable from a genuinely empty fixture list, so the app cannot tell the user "the feed is down." This is the single most visible defect in the product.

### M2 — Live tab is dead (`/api/live` → 502)
`/api/live` returns **502** `{"error":"Live scoreboard is temporarily unavailable."}`. The Live tab in the main nav is therefore permanently empty. This one at least reports an error status rather than faking 200.

### M3 — Standings returns empty for every league
`/api/standings?league=eng.1` → `200` with `entries: []` and the message *"No standings data available for Premier League. The season may not have started or standings are not published for this competition."* Same for `esp.1` and `fifa.world`.

That message is **false**. The season has started — the app serves MW11 results with real scores. Standings are simply not fetched. The message blames the data; the data is fine. Standings is a top-level nav item, so this is reachable in two taps from launch.

### M4 — `/value-accumulator` is a dead end (zero navigation)
The page has **no link, no `router.push`, no back control**. Every other sub-page has a `home` link; this one has none. A user who arrives — including via a PWA home-screen shortcut, which the manifest defines for this exact page — cannot leave except with the OS back gesture.

Verified: `grep` for `Link|router.|href` in `value-accumulator/page.tsx` returns only `<button>` elements.

### M5 — 8 missing slideshow images (8 × 404 on the installed home screen)
`BackgroundSlideshow` requests `/slides/slide1.jpg` … `slide8.jpg`. **`public/slides/` does not exist.** All eight 404 on every home-page load.

It degrades gracefully — `onError` calls `markFailed(i)` and skips the slide — so the user sees a static background instead of the intended slideshow. Cosmetic in appearance, but it is 8 failed requests per launch and the flagship visual is simply absent.

### M6 — Theme drift: ~13 of 19 routes are `#0F1117`, not the locked `#05070d`
The brief locks the palette to `#05070d`. Actual backgrounds:

| Background | Routes | Count |
|---|---|---|
| `#0F1117` | `/`, `/arbitrage`, `/correct-score`, `/correct-score/backtest`, `/first-5-minutes`, all 8 `/performance/*` | **13** |
| `#05070d` (correct) | `/profit-maximizer`, `/sure-corners`, `/tennis`, `/value-accumulator` | 4 |
| neither | — | 2 |

`PerformanceShell.tsx` — the wrapper for **all eight** `/performance` pages — hardcodes `bg-[#0F1117]`. `app/page.tsx` switches to `#0F1117` on every tab except "top". The `MatchDetail` modal is a full-screen `#0F1117` overlay.

So the app's background *changes colour* when you leave the home tab. On a PWA launched with a `#05070d` status bar, that is visible as a jump.

### M7 — No global header, footer, or nav
`layout.tsx` renders only `<PwaBridge />` and `{children}`. There is no shared chrome.

Consequences, each independently verified:
- Footers exist on **3 of 19** pages, each different (`page.tsx` slate-900 block, `tennis` border-t, `PerformanceShell` slate-800 block).
- Sub-pages like `/arbitrage` and `/performance/modes` are **outside** the home app's tab system. Their only escape is a `href="/"` link that triggers a **hard reload** into the hub.
- Nothing is consistent across pages because nothing is shared.

### M8 — Header collision at 375px: the menu button overlaps the nav
The `☰ Menu` button is `fixed top-3.5 right-3.5 z-50` — **outside** the header's flex layout, which is `justify-between` with no right padding reserved.

At 375px: brand block ≈162px + menu button 44px + 14px offset + 32px padding = **252px**, leaving ≈123px for a nav row whose four pills need ≈341px. The pills scroll horizontally, but **the last ~44px of that scroll area sits underneath the fixed menu button**, so "Standings" is partly covered.

### M9 — Prediction surfaces have no data
| Endpoint | Response |
|---|---|
| `/api/predictions` | `{"predictions":[]}` |
| `/api/daily-picks` | `{"totalMatches":0,"picks":[]}` |
| `/api/accumulator` | `{"accumulators":[],"message":"Not enough upcoming matches"}` |
| `/api/performance` | all-zero accuracy block, `recentMatches: []` |

`/api/accumulator` claims *"Not enough upcoming matches"* while `/api/fixtures` is concurrently serving **132 upcoming fixtures**. Same class of bug as M3: the message blames a shortage that does not exist.

### M10 — Three APIs return 500
| Endpoint | Error |
|---|---|
| `/api/slips` | `{"error":"Database request failed"}` |
| `/api/value-bets` | `{"error":"Failed"}` |
| `/api/accuracy` | `{"error":"Failed to compute accuracy"}` |

`/api/value-bets` is the backing store for a nav-level feature (the 💰 Value Bets menu entry). `/api/slips` indicates the database layer is not reachable — that will also affect verification and settlement, not just this endpoint.

### M11 — All 8 home-screen menu pages trigger a full document reload
The `☰` menu uses `router.push()` for its 8 sub-pages. That is client-side routing, but there is no shared layout, so each destination is a fresh document.

Confirmed from the server side: every sub-page SSR emits a complete `<!DOCTYPE html>` shell including `_next/static/css/...` per page, with no shared parent segment. Compared with `setTab()` — which is in-memory and instant — moving from Top → Accumulators is a document load.

On an installed PWA this is the difference between "native app" and "website". **M7 is the root cause**; this is its user-visible symptom.

---

## MINOR

| # | Defect | Detail |
|---|---|---|
| m1 | No security headers | Zero `Content-Security-Policy`, `X-Frame-Options`, `X-Content-Type-Options`, `Referrer-Policy`, `Permissions-Policy`, or HSTS. `next.config.ts` sets only `images.remotePatterns`. Framing and MIME-sniffing protections absent on an app that shows betting data. |
| m2 | `correct-score` scoreline table clips on mobile | `ScoreDetailOverlay.tsx:538` wraps a **6-column** table in `overflow-hidden` with no `overflow-x-auto`. Content is cut, not scrollable. The only table in the app with this bug. |
| m3 | Three colour systems in one app | Palette `#05070d`/`#F59E0B`; `#0F1117` family; and **404 uses of `bg-slate-900`/`bg-slate-800`** plus `#111827`, `#0b0f1a`, `#12151D`, `#0a0c12`. `value-accumulator` uses inline `style={{}}` throughout rather than the design tokens. |
| m4 | Two typography systems | `page.tsx` and the hub use `font-mono` for headings; `value-accumulator` uses inline styles; `PerformanceShell` uses Tailwind. No shared type scale. |
| m5 | Nav state lost on sub-page return | Because sub-pages are separate documents, returning from `/performance` lands on the `top` tab regardless of where the user left. `value-accumulator` cannot return at all. |
| m6 | No bottom nav on mobile | 16 tabs behind one `☰` dropdown at top-right; no thumb-reachable primary navigation. Design choice, but a 16-item dropdown is not a phone navigation pattern. |

---

## Verified working

- **Build:** `next build --webpack` exit 0, 19 routes.
- **All 16 pages:** HTTP 200, correct titles, non-trivial HTML.
- **PWA manifest:** valid — `name`/`short_name` "Gigi Givo", `#05070d`, standalone, maskable icon, 3 shortcuts.
- **PWA icons:** all four on disk at correct dimensions (192/512/maskable-512/apple-180).
- **Service worker:** `/sw.js` present, registers production-only, precache list resolves (manifest is served by Next `manifest.ts`, not `public/`, so it is not missing).
- **`/api/fixtures`:** 132 upcoming fixtures from openfootball, real team names and kickoffs.
- **`/api/leagues`:** 243 leagues with 38 KB of catalogue.
- **Internal links:** every `href` resolves to a real route. The one `/api/profit-maximizer` link is deliberate (raw JSON, `target="_blank"`).
- **Tables:** every wide table except m2 is inside a scroll container.

---

## Root cause, stated plainly

Two failures account for most of this report:

1. **ESPN is dead and its failure is swallowed.** `fetchScoreboard().catch(() => [])` turns an outage into "no data" across Home, Live, Standings, Accumulators, Daily Picks, Value Bets and the hub menu. A working source (openfootball) is already integrated and serving 132 fixtures through `/api/fixtures` — the other consumers were not migrated to it.

2. **There is no shared layout.** `layout.tsx` is a body tag. Everything else — chrome, background, footer, back-navigation — is re-implemented per page, which is why the theme, the footer, and the back button are each inconsistent in a different way.

Fix #1 and the app has data. Fix #2 and it stops being 19 websites.

---

## Not verified (and why)

- **Real 375px rendering.** No browser in this environment — no Playwright, and `npm run dev`/Chrome is unavailable. M8 and m2 are derived from CSS geometry and source inspection, and are marked as such. They should be confirmed on-device in Termux before being actioned.
- **PWA install-to-home-screen.** Requires a browser; manifest, icons, SW and headers were verified statically instead.
- **ESPN reachability from your network.** It is unreachable from this sandbox and returns `HTTP 000`. If it is also unreachable from your phone, M1–M4 are live, not sandbox artefacts. **This is the first thing to check** — it decides whether M1 is a data-source bug or a network one.
