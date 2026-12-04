"use client";

/**
 * Thin client boundary that runs once on app load and, if this device holds no
 * credential while the write endpoints are protected, sends the operator to
 * /setup. Renders nothing.
 *
 * Mounted in the root layout rather than inside a feature, for the same reason
 * PwaBridge is: an installed app can be launched straight into a deep link, and
 * a missing key has to be surfaced there too.
 *
 * It does NOT arm the cookie automatically — see the comment in
 * `src/app/actions/auth.ts` for why a zero-click arm is both non-functional
 * over http and unsafe in production.
 */

import { useEffect } from "react";
import { armStatus } from "@/app/actions/auth";

/** Don't bounce someone who is already on the page that fixes the problem. */
const SETUP_PATH = "/setup";

export function AuthBridge() {
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { armed, protected: isProtected } = await armStatus();
        if (cancelled || armed || !isProtected) return;
        if (globalThis.location?.pathname === SETUP_PATH) return;
        globalThis.location?.assign?.(SETUP_PATH);
      } catch {
        // A failed status probe must never take the hub down: the write
        // buttons will surface their own 401 if this device really is unarmed.
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  return null;
}
