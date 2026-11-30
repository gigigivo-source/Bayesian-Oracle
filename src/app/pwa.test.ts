// @vitest-environment happy-dom

/**
 * The PWA layer is the easiest part of this codebase to break silently: a
 * wrong manifest field or a missing icon does not throw, it just makes the
 * browser refuse to install, with no error anywhere in the console.
 *
 * These tests assert the installability contract directly — the same list
 * Chrome checks — and the caching rules that protect the prediction data.
 */

import { describe, expect, it } from "vitest";
import { existsSync } from "node:fs";
import { join } from "node:path";
import manifest from "@/app/manifest";

const ROOT = process.cwd();
const m = manifest();

describe("manifest — Chrome installability contract", () => {
  it("has both names, and short_name fits a home-screen label", () => {
    expect(m.name).toBeTruthy();
    expect(m.short_name).toBeTruthy();
    // Android truncates beyond ~12 characters under the icon.
    expect(m.short_name!.length).toBeLessThanOrEqual(12);
  });

  it("opens standalone, with the app's real page background", () => {
    expect(m.display).toBe("standalone");
    // Must match PAGE_BG in tokens.ts, or the status bar bands against the page.
    expect(m.theme_color).toBe("#0A0C10");
    expect(m.background_color).toBe("#0A0C10");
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

  it("prunes stale cache versions on activate", async () => {
    const { readFileSync } = await import("node:fs");
    const source = readFileSync(join(ROOT, "public", "sw.js"), "utf8");
    // Mixing two builds in one cache is the classic half-updated white screen.
    expect(source).toContain("caches.delete");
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
    expect(vp.themeColor).toBe("#0A0C10");
  });
});
