"use client";

/**
 * Install affordance — the "one tap" the whole task exists for.
 *
 * Behaviour differs by platform, and pretending otherwise produces a button
 * that does nothing on half the user's devices:
 *
 *   · Android / desktop Chromium fire `beforeinstallprompt`. We capture it,
 *     suppress the browser's own mini-infobar, and re-present it from our own
 *     button so it appears where the user is actually looking.
 *   · iOS Safari never fires that event. Installing is Share → "Add to Home
 *     Screen", and there is no API to trigger it. We show the instructions
 *     inline instead of a dead button.
 *   · Already installed → the banner never renders.
 *   · Dismissed → remembered, so it stops nagging. This is a tool used under
 *     deadline pressure; a banner that reappears every launch is hostile.
 *
 * Platform and dismissal are read through `useSyncExternalStore` rather than
 * `useState` + `useEffect`. Both values live outside React (the user agent and
 * localStorage), and reading them in an effect causes a server/client mismatch:
 * the server cannot know either value, so it renders the banner hidden and the
 * client then flips it visible on the first paint.
 */

import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { useServiceWorker } from "@/app/v4-predictor/_components/useServiceWorker";
import type { InstallPromptEvent } from "@/app/v4-predictor/_components/useServiceWorker";

const DISMISS_KEY = "v4.pwa.installDismissed.v1";

type Platform = "android" | "ios" | "desktop" | "other";

function detectPlatform(): Platform {
  const ua = navigator.userAgent;
  // iPadOS 13+ reports a desktop Safari UA; the touch-point check catches it.
  const isIPad = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1;
  if (/iPad|iPhone|iPod/.test(ua) || isIPad) return "ios";
  if (/Android/.test(ua)) return "android";
  if (/Chrome|Chromium|Edg\//.test(ua)) return "desktop";
  return "other";
}

/**
 * The user agent never changes, so this store has nothing to subscribe to.
 * `getServerSnapshot` returns "other" so the server renders no banner and the
 * client upgrade happens after hydration instead of erroring on it.
 */
const platformStore = {
  subscribe: () => () => {},
  getSnapshot: (): Platform => detectPlatform(),
  getServerSnapshot: (): Platform => "other",
};

/**
 * Dismissal lives in localStorage and changes only when we write it, so the
 * store notifies its own listeners. Failing to read it (private mode, disabled
 * storage) resolves to `true` — treat as dismissed rather than nag forever.
 */
const dismissListeners = new Set<() => void>();

const dismissedStore = {
  subscribe: (listener: () => void) => {
    dismissListeners.add(listener);
    return () => dismissListeners.delete(listener);
  },
  getSnapshot: (): boolean => {
    try {
      return window.localStorage.getItem(DISMISS_KEY) === "1";
    } catch {
      return true;
    }
  },
  getServerSnapshot: (): boolean => true,
};

function setDismissedPersisted(value: boolean) {
  try {
    window.localStorage.setItem(DISMISS_KEY, value ? "1" : "0");
  } catch {
    /* non-fatal: the banner simply reappears next launch */
  }
  for (const listener of dismissListeners) listener();
}

export function InstallBanner() {
  const { standalone } = useServiceWorker();
  const platform = useSyncExternalStore(
    platformStore.subscribe,
    platformStore.getSnapshot,
    platformStore.getServerSnapshot,
  );
  const dismissed = useSyncExternalStore(
    dismissedStore.subscribe,
    dismissedStore.getSnapshot,
    dismissedStore.getServerSnapshot,
  );

  const [prompt, setPrompt] = useState<InstallPromptEvent | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const onPrompt = (event: Event) => {
      // Suppress Chrome's own install UI; ours is better placed and themed.
      event.preventDefault();
      setPrompt(event as InstallPromptEvent);
    };
    const onInstalled = () => {
      setPrompt(null);
      setDismissedPersisted(true);
    };
    window.addEventListener("beforeinstallprompt", onPrompt);
    window.addEventListener("appinstalled", onInstalled);
    return () => {
      window.removeEventListener("beforeinstallprompt", onPrompt);
      window.removeEventListener("appinstalled", onInstalled);
    };
  }, []);

  const install = useCallback(async () => {
    if (!prompt) return;
    setBusy(true);
    try {
      await prompt.prompt();
      const { outcome } = await prompt.userChoice;
      if (outcome === "accepted") setDismissedPersisted(true);
      setPrompt(null);
    } finally {
      setBusy(false);
    }
  }, [prompt]);

  const dismiss = useCallback(() => setDismissedPersisted(true), []);

  // Nothing to offer: installed, dismissed, or no install path on this browser.
  if (standalone || dismissed) return null;
  if (platform === "other") return null;
  if (platform !== "ios" && !prompt) return null;

  return (
    <aside
      aria-label="Install app"
      className="mx-auto mb-2 max-w-md rounded-2xl border border-cyan-400/25 bg-gradient-to-br from-cyan-500/[0.10] via-white/[0.03] to-transparent p-3"
    >
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-[13px] font-bold leading-tight text-white">
            Install Bayesian Oracle
          </p>

          {platform === "ios" ? (
            <p className="mt-1 text-[12px] leading-snug text-slate-400">
              Tap{" "}
              <span className="font-semibold text-slate-200">Share</span> then{" "}
              <span className="font-semibold text-slate-200">
                Add to Home Screen
              </span>{" "}
              to open the full platform, without the address bar.
            </p>
          ) : (
            <p className="mt-1 text-[12px] leading-snug text-slate-400">
              Add the platform to your home screen — full-screen, no address bar.
            </p>
          )}
        </div>

        <div className="flex shrink-0 flex-col gap-1.5">
          {platform !== "ios" && (
            <button
              type="button"
              onClick={install}
              disabled={busy}
              data-compact
              className="rounded-xl bg-gradient-to-b from-amber-300 to-amber-500 px-3 py-2 text-[12px] font-black text-slate-950 shadow-sm disabled:opacity-60"
            >
              {busy ? "Opening…" : "Install"}
            </button>
          )}
          <button
            type="button"
            onClick={dismiss}
            data-compact
            className="rounded-xl px-3 py-1.5 text-[11px] font-semibold text-slate-500 ring-1 ring-inset ring-white/[0.08]"
          >
            Not now
          </button>
        </div>
      </div>
    </aside>
  );
}
