"use client";

/**
 * Registers the service worker, once, and surfaces install state to the UI.
 *
 * Registration is deliberately gated on `NODE_ENV === "production"`. A service
 * worker left running in development caches build output that no longer exists
 * after the next edit, which produces the single most confusing failure mode in
 * Next.js: the dev server serves code you already changed. It also keeps
 * `npm run dev` free of cache-related noise.
 */

import { useEffect, useState } from "react";

export interface InstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed" }>;
}

/**
 * Registers `/sw.js` and returns whether the app is currently running
 * standalone (installed to the home screen).
 */
export function useServiceWorker(): { standalone: boolean } {
  const [standalone, setStandalone] = useState(false);

  useEffect(() => {
    // iOS reports installed state through `navigator.standalone`, which is not
    // in the standard Navigator type.
    const nav = window.navigator as Navigator & { standalone?: boolean };
    const media = window.matchMedia("(display-mode: standalone)");
    const sync = () => setStandalone(media.matches || nav.standalone === true);
    sync();
    media.addEventListener?.("change", sync);
    return () => media.removeEventListener?.("change", sync);
  }, []);

  useEffect(() => {
    if (process.env.NODE_ENV !== "production") return;
    if (!("serviceWorker" in navigator)) return;

    // Do not let the HTTP cache delay discovering a new worker after deploy.
    // The worker handles activation-time refreshes itself, so a stale client
    // bundle cannot miss the notification.
    navigator.serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch((error) => {
      console.warn("[pwa] service worker registration failed:", error);
    });
  }, []);

  return { standalone };
}
