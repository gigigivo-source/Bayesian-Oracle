/*
 * Service worker — deliberately hand-written, deliberately small.
 *
 * Scope: the whole platform, not one feature. The installed icon launches `/`,
 * and every feature route is reached from there. Navigating the platform after install must feel like
 * navigation, not like a cold load of a website.
 *
 * Why not next-pwa / workbox: this project builds with Turbopack (the default
 * in Next 16), and every PWA plugin in that family is a webpack plugin. Adding
 * one would force `next build --webpack` forever, pinning the whole app to a
 * deprecated pipeline to gain a feature that needs ~140 lines.
 *
 * Why a fetch handler is not optional: Chrome only offers "Install app" to
 * pages whose service worker has one. A manifest without this file installs
 * nothing — silently.
 *
 * Caching philosophy — this is a live prediction tool, so stale data is a bug,
 * not a feature:
 *
 *   · The API (`/api/**`) is NEVER cached. `/` alone calls `/api/top`,
 *     `/api/live`, `/api/leagues`, `/api/fixtures`, `/api/standings`,
 *     `/api/search`, `/api/verify`, `/api/value-bets` — 67 route handlers in
 *     all. A cached slate would show last matchweek's fixtures to someone
 *     making a decision with money at stake. Offline, those requests fail
 *     outright and the UI's existing error states show. A visible failure
 *     beats a confident wrong answer.
 *   · Next.js build output (/_next/static/) is left to Next and the browser's
 *     HTTP cache. The worker must not pin client chunks across deployments:
 *     serving an old chunk with new HTML causes hydration failures.
 *   · Small icons and the manifest can be cached by the worker; they are not
 *     part of the React client runtime.
 *   · Nothing is pre-cached at install. The platform has 18 routes and
 *     ~9k lines behind them; pre-caching a shell would either be useless (the
 *     hub's content is all API data) or enormous. Routes are cached on first
 *     successful visit, then revalidated.
 *   · Navigations that miss the cache get an explicit offline response rather
 *     than the browser's dinosaur.
 *
 * Overrides live in localStorage and are untouched by any of this.
 */

// Bump on deploy to evict prior pages/assets and force existing clients to
// load a fresh document. Version 5 also stops SW cache-first serving of Next.js
// chunks, which could pair an old client bundle with current server HTML.
const VERSION = "oracle-pwa-v5";
const STATIC_CACHE = `${VERSION}-static`;
const PAGE_CACHE = `${VERSION}-pages`;

/**
 * Only genuinely static things are pre-cached at install. `/` is deliberately
 * excluded: it is server-rendered as a client shell, and caching it before any
 * successful render could strand a blank page. It is cached on first visit.
 */
const PRECACHE = ["/icons/icon-192.png", "/manifest.webmanifest"];

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(STATIC_CACHE);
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
      // A deployment can update the server HTML before an old client bundle
      // has been replaced. Detect old caches before pruning them, then refresh
      // every open tab after this worker takes control. This runs in the worker
      // itself, so even a stale page bundle cannot miss the update notification.
      const keys = await caches.keys();
      const oldCaches = keys.filter(
        (key) => key.startsWith("oracle-pwa-") && !key.startsWith(`${VERSION}-`),
      );
      const clientsToRefresh = oldCaches.length > 0
        ? await self.clients.matchAll({ type: "window", includeUncontrolled: true })
        : [];

      await Promise.all(oldCaches.map((key) => caches.delete(key)));
      await self.clients.claim();

      // Start navigations after claim but don't wait for them as part of worker
      // activation: the navigations themselves may need this worker to activate.
      for (const client of clientsToRefresh) {
        try {
          void client.navigate(client.url).catch(() => {
            // A tab may close or navigate on its own while the worker activates.
          });
        } catch {
          // A client may disappear between matchAll and navigate.
        }
      }
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;

  if (request.method !== "GET") return;

  const url = new URL(request.url);

  // Only our own origin. Never intercept third-party requests — team crests
  // are loaded directly from their provider CDNs.
  if (url.origin !== self.location.origin) return;

  // Live predictions and fixtures are never cached. Fail loudly instead of
  // lying quietly.
  if (url.pathname.startsWith("/api/")) return;

  // Do not SW-cache Next.js scripts or CSS. A service-worker cache can outlive
  // a deploy and return an old client bundle for current server-rendered HTML;
  // let Next's versioned URLs and the browser/CDN HTTP cache handle these.
  if (url.pathname.startsWith("/_next/static/")) return;

  // A few tiny non-runtime assets are safe to cache-first.
  if (url.pathname.startsWith("/icons/") || url.pathname === "/manifest.webmanifest") {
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
    // Only cache a render that actually succeeded. Caching a 404 or a 500
    // would pin the error until the next deploy.
    if (response.ok && response.status === 200) {
      const cache = await caches.open(PAGE_CACHE);
      cache.put(new Request(request.url), response.clone());
    }
    return response;
  } catch {
    // `ignoreSearch` so `/?tab=value` still matches the cached `/`, and a
    // deep-linked feature with a query string matches that feature's cached
    // shell — the content itself is API-driven and is fetched fresh by the
    // client.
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
<meta name="theme-color" content="#05070d">
<title>Offline — Gigi Givo</title>
<style>
  :root{color-scheme:dark}
  body{margin:0;min-height:100dvh;display:grid;place-items:center;background:#05070d;
       color:#e2e8f0;font:16px/1.5 ui-sans-serif,system-ui,-apple-system,sans-serif;
       padding:24px;text-align:center;-webkit-font-smoothing:antialiased}
  .wrap{max-width:22rem}
  .mark{width:56px;height:56px;margin:0 auto 18px;border-radius:14px;
        background:linear-gradient(135deg,#F59E0B,#FF8C00);display:grid;place-items:center;
        box-shadow:0 8px 28px -8px rgba(245,158,11,.5)}
  .mark span{display:block;width:26px;height:26px;background:#0a0c12;
             transform:rotate(45deg);border-radius:4px;position:relative}
  .mark span::after{content:"";position:absolute;inset:8px;border-radius:50%;background:#F59E0B}
  h1{margin:0 0 8px;font-size:19px;font-weight:800;letter-spacing:-.01em;color:#fff}
  p{margin:0 0 20px;font-size:14px;color:#94a3b8}
  button{width:100%;padding:14px 20px;border:0;border-radius:14px;cursor:pointer;
         background:linear-gradient(135deg,#F59E0B,#FF8C00);color:#0b1020;
         font-size:15px;font-weight:800;min-height:48px}
</style></head>
<body><div class="wrap">
  <div class="mark"><span></span></div>
  <h1>No connection</h1>
  <p>Fixtures and predictions are fetched live and are never cached — a stale number is worse than no number. Reconnect to load the platform.</p>
  <button onclick="location.reload()">Try again</button>
</div></body></html>`;
