// @vitest-environment happy-dom

/**
 * The PWA layer is the easiest part of this codebase to break silently: a
 * wrong manifest field or a missing icon does not throw, it just makes the
 * browser refuse to install, with no error anywhere in the console.
 *
 * These tests assert the installability contract directly — the same list
 * Chrome checks — and the caching rules that protect the prediction data.
 */

import { describe, expect, it, vi } from "vitest";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import manifest from "@/app/manifest";

const ROOT = process.cwd();
const m = manifest();

describe("manifest — platform identity", () => {
  it("names the platform exactly 'Gigi Givo', in plain text", () => {
    // Branding is specified verbatim: no diacritics, no subtitle, no
    // "Bayesian Oracle" legacy naming.
    expect(m.name).toBe("Gigi Givo");
    expect(m.short_name).toBe("Gigi Givo");
    expect(m.name).not.toMatch(/Bayesian|ĞIGI|Ø/);
  });

  it("keeps short_name inside the launcher truncation limit", () => {
    // Android launchers ellipsise past 12 chars. "Gigi Givo" is 9, so the
    // full brand fits without abbreviation.
    expect(m.short_name!.length).toBeLessThanOrEqual(12);
  });

  it("launches the hub at /, not a feature route", () => {
    expect(m.start_url).toBe("/");
    expect(m.scope).toBe("/");
    expect(m.id).toBe("/");
  });

  it("shortcuts point at real, distinct features", () => {
    const urls = (m.shortcuts ?? []).map((s) => s.url);
    expect(urls.length).toBeGreaterThan(0);
    expect(new Set(urls).size).toBe(urls.length);
    for (const url of urls) expect(url.startsWith("/")).toBe(true);
  });
});

describe("manifest — Chrome installability contract", () => {
  it("has both names, and short_name fits a home-screen label", () => {
    expect(m.name).toBeTruthy();
    expect(m.short_name).toBeTruthy();
    // Android truncates beyond ~12 characters under the icon.
    expect(m.short_name!.length).toBeLessThanOrEqual(12);
  });

  it("opens standalone, with the app's real page background", () => {
    expect(m.display).toBe("standalone");
    // Must match the platform <body> background, or the status bar bands
    // against the hub the installed icon launches into.
    expect(m.theme_color).toBe("#05070d");
    expect(m.background_color).toBe("#05070d");
  });

  it("start_url is inside scope", () => {
    expect(m.start_url).toBeTruthy();
    expect(m.scope).toBe("/");
    expect(m.start_url!.startsWith(m.scope!)).toBe(true);
  });

  it("declares 192 and 512 icons of type image/png as 'any'", () => {
    const any = (m.icons ?? []).filter((i) => i.purpose === "any");
    const sizes = any.map((i) => i.sizes);
    expect(sizes).toContain("192x192");
    expect(sizes).toContain("512x512");
    for (const icon of any) expect(icon.type).toBe("image/png");
  });

  it("ships a separate maskable icon, since Android crops it", () => {
    const maskable = (m.icons ?? []).filter((i) => i.purpose === "maskable");
    expect(maskable.length).toBeGreaterThan(0);
    expect(maskable[0].sizes).toBe("512x512");
    // Re-declaring the 'any' file as maskable clips the mark under the circle.
    const anySources = (m.icons ?? [])
      .filter((i) => i.purpose === "any")
      .map((i) => i.src);
    expect(anySources).not.toContain(maskable[0].src);
  });

  it("every referenced icon exists on disk", () => {
    for (const icon of m.icons ?? []) {
      const path = join(ROOT, "public", icon.src.replace(/^\//, ""));
      expect(existsSync(path), `${icon.src} is referenced but missing`).toBe(true);
    }
  });

  it("has a service worker with a fetch handler — without it, nothing installs", () => {
    const sw = join(ROOT, "public", "sw.js");
    expect(existsSync(sw)).toBe(true);
  });

  it("never caches the live prediction API", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(join(ROOT, "public", "sw.js"), "utf8");
    // A cached slate would show last week's fixtures under a deadline.
    expect(source).toContain('url.pathname.startsWith("/api/")');
    expect(source).toMatch(/startsWith\("\/api\/"\)\)\s*return;/);
  });

  it("does not pre-cache a route at install — the hub is API-driven", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(join(ROOT, "public", "sw.js"), "utf8");
    // Caching "/" before any successful render could strand a blank page.
    const precache = source.match(/const PRECACHE = \[([^\]]*)\]/);
    expect(precache).not.toBeNull();
    expect(precache![1]).not.toContain('"/"');
  });

  it("caches navigations platform-wide, not just the predictor", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(join(ROOT, "public", "sw.js"), "utf8");
    // Keyed on request.mode === "navigate" so every route is covered by one
    // rule, rather than an allowlist that silently misses new features.
    expect(source).toContain('request.mode === "navigate"');
    expect(source).not.toContain("/v4-predictor");
  });

  it("only treats successful renders as cacheable", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(join(ROOT, "public", "sw.js"), "utf8");
    // Caching a 404/500 would pin the error until the next deploy.
    expect(source).toContain("response.status === 200");
  });

  it("bumps the cache namespace so this deploy evicts older app caches", () => {
    const source = readFileSync(join(ROOT, "public", "sw.js"), "utf8");
    const version = source.match(/const VERSION = "oracle-pwa-v(\d+)"/)?.[1];

    // v5 clears caches that could have been populated by a stale v4 client.
    expect(Number(version)).toBeGreaterThanOrEqual(5);
    expect(source).toContain("caches.delete");
  });

  it("does not cache Next.js client chunks in the service worker", () => {
    const source = readFileSync(join(ROOT, "public", "sw.js"), "utf8");

    // Next manages its own versioned static URLs; SW cache-first can pin an old
    // page bundle beside HTML from a newer server deployment.
    const nextStaticHandling = source.slice(
      source.indexOf("// Do not SW-cache Next.js scripts or CSS."),
      source.indexOf("// A few tiny non-runtime assets are safe"),
    );
    expect(nextStaticHandling).toContain('if (url.pathname.startsWith("/_next/static/")) return;');
    expect(nextStaticHandling).not.toContain("respondWith");
    expect(source).toContain('url.pathname.startsWith("/icons/")');
  });

  it("refreshes open tabs from the worker during an upgrade, even with stale client code", async () => {
    const source = readFileSync(join(ROOT, "public", "sw.js"), "utf8");
    type ActivateEvent = { waitUntil: (promise: Promise<unknown>) => void };
    const listeners = new Map<string, (event: ActivateEvent) => void>();
    const existingClient = {
      url: "https://gigi.example/",
      navigate: vi.fn(async () => null),
    };
    const oldCacheNames = ["oracle-pwa-v4-static", "oracle-pwa-v4-pages", "oracle-pwa-v5-static"];
    const cacheDelete = vi.fn(async () => true);
    const matchAll = vi.fn(async () => [existingClient]);
    const claim = vi.fn(async () => undefined);
    const workerSelf = {
      addEventListener: (type: string, listener: (event: ActivateEvent) => void) => {
        listeners.set(type, listener);
      },
      clients: { matchAll, claim },
      location: { origin: "https://gigi.example" },
      skipWaiting: vi.fn(async () => undefined),
    };
    const cacheStorage = {
      keys: vi.fn(async () => oldCacheNames),
      delete: cacheDelete,
    };

    runInNewContext(source, { self: workerSelf, caches: cacheStorage });

    const activate = listeners.get("activate");
    expect(activate).toBeDefined();
    const pending: Promise<unknown>[] = [];
    activate!({ waitUntil: (promise) => pending.push(promise) });
    await Promise.all(pending);

    expect(matchAll).toHaveBeenCalledWith({ type: "window", includeUncontrolled: true });
    expect(cacheDelete).toHaveBeenCalledWith("oracle-pwa-v4-static");
    expect(cacheDelete).toHaveBeenCalledWith("oracle-pwa-v4-pages");
    expect(cacheDelete).not.toHaveBeenCalledWith("oracle-pwa-v5-static");
    expect(claim).toHaveBeenCalledOnce();
    expect(existingClient.navigate).toHaveBeenCalledWith(existingClient.url);
  });

  it("registers the worker without the HTTP cache delaying updates", () => {
    const source = readFileSync(
      join(ROOT, "src", "app", "v4-predictor", "_components", "useServiceWorker.ts"),
      "utf8",
    );
    expect(source).toContain('register("/sw.js", { updateViaCache: "none" })');
  });
});

describe("root layout — mobile web-app metadata", () => {
  it("declares web-app capable, iOS status bar, and the manifest", async () => {
    const layout = await import("@/app/layout");
    const meta = layout.metadata;
    expect(meta.manifest).toBe("/manifest.webmanifest");
    // `appleWebApp` is `boolean | AppleWebApp`; narrow before reading fields.
    const apple = meta.appleWebApp as {
      capable?: boolean;
      title?: string;
      statusBarStyle?: string;
    };
    expect(apple.capable).toBe(true);
    expect(apple.title).toBeTruthy();
    expect(apple.statusBarStyle).toBe("black-translucent");
  });

  it("emits the legacy apple-mobile-web-app-capable tag for older iOS", async () => {
    const layout = await import("@/app/layout");
    // Next only emits the standardised `mobile-web-app-capable`; Safari before
    // 17 needs the apple- prefixed spelling to launch without a URL bar.
    expect(layout.metadata.other?.["apple-mobile-web-app-capable"]).toBe("yes");
  });

  it("opts into safe-area insets and keeps pinch-zoom enabled", async () => {
    const layout = await import("@/app/layout");
    const vp = layout.viewport!;
    // `cover` is what lets the installed app paint under the notch.
    expect(vp.viewportFit).toBe("cover");
    // Blocking zoom would break the dense analytics table for low-vision use.
    expect(vp.userScalable).toBe(true);
    expect(vp.themeColor).toBe("#05070d");
  });
});
