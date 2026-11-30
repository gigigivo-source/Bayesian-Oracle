"use client";

/**
 * Thin client boundary that registers the service worker for the whole app.
 *
 * It renders nothing. Mounted in the root layout rather than inside a feature
 * so that installing from any entry point works, and so that an installed app
 * launched straight into a deep link still registers.
 *
 * Lives at `src/app/_components/` because it belongs to the platform shell;
 * it previously sat under `v4-predictor/_components/`, which implied a
 * dependency on the predictor that does not exist.
 */

import { useServiceWorker } from "@/app/v4-predictor/_components/useServiceWorker";

export function PwaBridge() {
  useServiceWorker();
  return null;
}
