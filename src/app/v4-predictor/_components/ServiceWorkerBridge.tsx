"use client";

/**
 * Thin client boundary that registers the service worker for the whole app.
 *
 * It renders nothing. Mounted in the root layout rather than the predictor page
 * so that installing from any entry point works, and so that an installed app
 * launched straight into a deep link still registers.
 */

import { useServiceWorker } from "./useServiceWorker";

export function ServiceWorkerBridge() {
  useServiceWorker();
  return null;
}
