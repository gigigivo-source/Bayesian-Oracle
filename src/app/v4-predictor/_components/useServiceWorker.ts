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

// Both the root PwaBridge and the Home install banner use this hook. Share the
// update-reload guard so a single controllerchange cannot trigger two reloads.
let serviceWorkerUpdateReloadStarted = false;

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

    const serviceWorker = navigator.serviceWorker;
    const wasAlreadyControlled = Boolean(serviceWorker.controller);
    const reloadAfterWorkerUpdate = () => {
      // A new worker can replace cached Next.js chunks while this document is
      // still open. Reload only existing PWA clients; the first install already
      // loaded its shell from the current deployment.
      if (!wasAlreadyControlled || serviceWorkerUpdateReloadStarted) return;
      serviceWorkerUpdateReloadStarted = true;
      window.location.reload();
    };
    serviceWorker.addEventListener("controllerchange", reloadAfterWorkerUpdate);

    // Do not let the HTTP cache delay discovering a new worker after deploy.
    // Activation clears the old app shell, and controllerchange reloads any
    // already-open page so its HTML and client bundle come from one build.
    serviceWorker.register("/sw.js", { updateViaCache: "none" }).catch((error) => {
      console.warn("[pwa] service worker registration failed:", error);
    });

    return () => serviceWorker.removeEventListener("controllerchange", reloadAfterWorkerUpdate);
  }, []);

  return { standalone };
}
