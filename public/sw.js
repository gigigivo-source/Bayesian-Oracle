/*
 * Service worker — deliberately hand-written, deliberately small.
 *
 * Why not next-pwa / workbox: this project builds with Turbopack (the default
 * in Next 16), and every PWA plugin in that family is a webpack plugin. Adding
 * one would force `next build --webpack` forever, pinning the whole app to a
 * deprecated pipeline to gain a feature that needs ~90 lines.
 *
 * Why a fetch handler is not optional: Chrome only offers "Install app" to
 * pages whose service worker has one. A manifest without this file installs
 * nothing — silently.
 *
 * Caching philosophy — this is a live prediction tool, so stale data is a bug,
 * not a feature:
 *
 *   · The API (`/api/**`) is NEVER cached. A cached slate would show last
 *     matchweek's fixtures to someone making a decision with money at stake.
 *     Offline, it fails outright — the UI already handles a fetch error, and
 *     a visible failure beats a confident wrong answer.
 *   · `/v4-predictor*` pages are network-first: fresh when online, last known
 *     copy when not.
 *   · Only immutable build output (/_next/static/) is cache-first. Those URLs
 *     are content-hashed, so a hit can never be stale.
 *   · Navigations that miss the cache get an explicit offline response rather
 *     than the browser's dinosaur.
 *
 * Overrides live in localStorage and are untouched by any of this.
 */

const VERSION = "v4-pwa-v1";
const SHELL_CACHE = `${VERSION}-shell`;
const STATIC_CACHE = `${VERSION}-static`;

/** Pre-cache the two entry points so a cold offline launch still works. */
const PRECACHE = ["/v4-predictor", "/icons/icon-192.png", "/manifest.webmanifest"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(SHELL_CACHE);
      // Individual failures must not abort the install: one flaky asset would
      // otherwise leave the app permanently un-installable.
      await Promise.allSettled(PRECACHE.map((url) => cache.add(url)));
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // Drop caches from older versions so a deploy cannot serve a mix of two
      // builds — the classic "half-updated Next.js app" white screen.
      const keys = await caches.keys();
      await Promise.all(
        keys.filter((k) => !k.startsWith(VERSION)).map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;

  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Only our own origin. Never intercept third-party requests.
  if (url.origin !== self.location.origin) return;

  // Live predictions are never cached. Fail loudly instead of lying quietly.
  if (url.pathname.startsWith("/api/")) return;

  // Immutable, content-hashed build output — safe to serve from cache forever.
  if (url.pathname.startsWith("/_next/static/") || url.pathname.startsWith("/icons/")) {
    event.respondWith(cacheFirst(request, STATIC_CACHE));
    return;
  }

  // Page navigations: network-first, cache the result, fall back when offline.
  if (request.mode === "navigate") {
    event.respondWith(networkFirstNavigation(request));
  }
});

async function cacheFirst(request, cacheName) {
  const cached = await caches.match(request);
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(cacheName);
      cache.put(request, response.clone());
    }
    return response;
  } catch {
    return new Response("", { status: 504, statusText: "Offline" });
  }
}

async function networkFirstNavigation(request) {
  try {
    const response = await fetch(request);
    if (response.ok) {
      const cache = await caches.open(SHELL_CACHE);
      // Keyed by pathname, not the full URL: `?week=13` and `?week=14` are the
      // same page shell, and the slate itself is fetched fresh by the client.
      cache.put(new Request(request.url), response.clone());
    }
    return response;
  } catch {
    const cached = await caches.match(request, { ignoreSearch: true });
    if (cached) return cached;
    return new Response(OFFLINE_HTML, {
      status: 503,
      headers: { "Content-Type": "text/html; charset=utf-8" },
    });
  }
}

const OFFLINE_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Offline — V4 Predictor</title>
<style>
  :root{color-scheme:dark}
  body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#0A0C10;
       color:#e2e8f0;font:16px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif;
       padding:24px;text-align:center;-webkit-font-smoothing:antialiased}
  .wrap{max-width:22rem}
  h1{margin:0 0 8px;font-size:20px;font-weight:900;letter-spacing:-0.01em;color:#fff}
  p{margin:0 0 20px;font-size:14px;color:#94a3b8}
  button{width:100%;padding:14px 20px;border:0;border-radius:14px;cursor:pointer;
         background:linear-gradient(180deg,#fbbf24,#f59e0b);color:#0b1020;
         font-size:15px;font-weight:800;min-height:48px}
  .dot{display:inline-block;width:8px;height:8px;border-radius:999px;
       background:#f59e0b;margin-right:8px;vertical-align:middle}
</style></head>
<body><div class="wrap">
  <h1><span class="dot"></span>No connection</h1>
  <p>The slate is fetched live and is never cached — a stale prediction is worse than no prediction. Reconnect to load this matchweek.</p>
  <button onclick="location.reload()">Try again</button>
</div></body></html>`;
