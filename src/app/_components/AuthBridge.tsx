"use client";

/**
 * Thin client boundary that runs once on app load. The server action arms a
 * loopback browser automatically in local development; if this device remains
 * unarmed while writes are protected, send the operator to /setup. Renders
 * nothing.
 *
 * Mounted in the root layout rather than inside a feature, for the same reason
 * PwaBridge is: an installed app can be launched straight into a deep link, and
 * a missing key has to be surfaced there too.
 *
 * Automatic issuance is limited to localhost in non-production mode. Public
 * deployments never hand credentials to anonymous visitors; they use /setup.
 */

import { useEffect } from "react";
import { bootstrapAuthAction } from "@/app/actions/auth";

/** Don't bounce someone who is already on the page that fixes the problem. */
const SETUP_PATH = "/setup";

export function AuthBridge() {
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const { armed, protected: isProtected } = await bootstrapAuthAction();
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
