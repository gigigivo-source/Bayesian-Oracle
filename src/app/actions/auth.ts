"use server";

// ĞIGI GIVØ — Step 6: arm the browser with an httpOnly cookie.
//
// PR #256 put APP_SECRET in front of every mutating route. That closed the
// endpoints to the public internet, but the browser cannot present a bearer
// header without holding the secret — and holding the secret means shipping it
// in the bundle (`NEXT_PUBLIC_*`), which is the exact leak this whole exercise
// exists to prevent.
//
// The resolution is that the secret never travels. This action runs on the
// server, and stores a SHA-256 derivation of APP_SECRET in an httpOnly cookie.
// The guard (`isAuthorizedApp`) accepts that derived value as a bearer
// credential for this app; the raw server secret never enters the browser
// bundle. Rotating APP_SECRET invalidates every issued cookie.
//
// This is NOT a login flow. There is no user table and no session store; it is
// the smallest single-operator mechanism that satisfies Step 6 without a
// schema change.

import { cookies, headers } from "next/headers";
import {
  APP_AUTH_COOKIE,
  appAuthCookieToken,
  appSecret,
  safeEqual,
} from "@/lib/apiAuth";

export interface ArmResult {
  ok: boolean;
  /** Machine-readable cause so the UI can stay quiet about expected cases. */
  reason?: "disabled" | "wrong-key" | "unconfigured";
  error?: string;
}

/** One year. The cookie is a credential, not a session; it is refreshed on use. */
const MAX_AGE_S = 60 * 60 * 24 * 365;

function isLoopbackHost(authority: string | null): boolean {
  if (!authority) return false;

  // Host and X-Forwarded-Host may include a port or a proxy list. Only permit
  // exact loopback hostnames; private/LAN IPs are intentionally not trusted
  // because any other device on the same network could reach them too.
  const values = authority.split(",");
  return values.length > 0 && values.every((candidate) => {
    const value = candidate.trim().toLowerCase();
    if (!value || /[\/\\@?#\s]/.test(value)) return false;

    let hostname = value;
    if (value.startsWith("[")) {
      const close = value.indexOf("]");
      if (close < 0) return false;
      hostname = value.slice(1, close);
    } else {
      const colon = value.lastIndexOf(":");
      if (colon >= 0 && value.indexOf(":") === colon) {
        hostname = value.slice(0, colon);
      }
    }

    hostname = hostname.replace(/\.$/, "");
    return hostname === "localhost" || hostname === "127.0.0.1" || hostname === "::1";
  });
}

/**
 * Called by the root-layout bridge on mount. In a local development run, the
 * server can arm a loopback browser automatically from its server-only
 * APP_SECRET. This is deliberately unavailable in production and through
 * non-loopback hosts: otherwise an anonymous request could mint its own
 * credential and nullify the route guards. Remote/production devices continue
 * through the one-time key form below.
 */
export async function bootstrapAuthAction(): Promise<{ armed: boolean; protected: boolean }> {
  const secret = appSecret();
  if (secret.length === 0) return { armed: false, protected: false };

  const jar = await cookies();
  const token = jar.get(APP_AUTH_COOKIE)?.value ?? "";
  const expected = appAuthCookieToken(secret);
  const armed = [expected, secret].reduce(
    (valid, candidate) => safeEqual(token, candidate) || valid,
    false,
  );
  if (armed) return { armed: true, protected: true };

  // No zero-click credential minting in production. Restrict local automatic
  // setup to loopback hostnames; do not trust a LAN IP or a public deployment.
  const secureCookie = process.env.NODE_ENV === "production";
  if (secureCookie) {
    return { armed: false, protected: true };
  }
  const requestHeaders = await headers();
  const requestHost = requestHeaders.get("host");
  const forwardedHost = requestHeaders.get("x-forwarded-host");
  if (
    !isLoopbackHost(requestHost) ||
    (forwardedHost !== null && !isLoopbackHost(forwardedHost))
  ) {
    return { armed: false, protected: true };
  }

  jar.set(APP_AUTH_COOKIE, expected, {
    httpOnly: true,
    sameSite: "strict",
    secure: secureCookie,
    path: "/",
    maxAge: MAX_AGE_S,
  });
  return { armed: true, protected: true };
}

/**
 * Issue the httpOnly cookie when the caller proves it may.
 *
 * The proof is `setupKey`, compared to APP_SECRET with the same constant-time
 * primitive the routes use. The browser submits it only from the password
 * field on `/setup`; it is never compiled into the client bundle. The local
 * development bridge can arm loopback browsers automatically, but production
 * and non-loopback hosts always require this explicit proof.
 */
export async function armAction(setupKey?: string): Promise<ArmResult> {
  const secret = appSecret();

  // No secret configured: the guard is already a no-op outside production and
  // fails closed in it. Nothing to arm, and saying so beats a silent 401 later.
  if (secret.length === 0) {
    return {
      ok: false,
      reason: "unconfigured",
      error: "APP_SECRET is not set on the server, so there is nothing to arm.",
    };
  }

  // A NEXT_PUBLIC_ copy of the secret is a bundle leak, not a configuration.
  // Refuse loudly rather than quietly accepting a value that is already public.
  if ((process.env.NEXT_PUBLIC_APP_SECRET ?? "").trim().length > 0) {
    return {
      ok: false,
      reason: "unconfigured",
      error:
        "NEXT_PUBLIC_APP_SECRET is set. That inlines the secret into the browser bundle — remove it and use APP_SECRET only.",
    };
  }

  const presented = (setupKey ?? "").trim();
  if (presented.length === 0) {
    // The no-argument call from the page. Expected, not an error.
    return { ok: false, reason: "disabled" };
  }
  if (!safeEqual(presented, secret)) {
    return { ok: false, reason: "wrong-key", error: "Setup key rejected." };
  }

  const jar = await cookies();
  jar.set(APP_AUTH_COOKIE, appAuthCookieToken(secret), {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.NODE_ENV === "production",
    path: "/",
    maxAge: MAX_AGE_S,
  });

  return { ok: true };
}

/**
 * Report whether this browser currently holds a usable cookie, without
 * revealing anything about the secret. Used by the setup page to decide
 * whether to show the "already armed" state.
 */
export async function armStatus(): Promise<{ armed: boolean; protected: boolean }> {
  const secret = appSecret();
  // `protected` says only whether writes require a credential — never anything
  // about the secret itself. The client needs it to tell "open, nothing to do"
  // apart from "locked and this device has no key", which look identical to a
  // cookie check alone.
  if (secret.length === 0) return { armed: false, protected: false };
  const jar = await cookies();
  const token = jar.get(APP_AUTH_COOKIE)?.value ?? "";
  const armed = [secret, appAuthCookieToken(secret)].reduce(
    (valid, candidate) => safeEqual(token, candidate) || valid,
    false,
  );
  return { armed, protected: true };
}

/** Clear the cookie. Used by the setup page's "disarm" control. */
export async function disarmAction(): Promise<{ ok: true }> {
  const jar = await cookies();
  jar.delete(APP_AUTH_COOKIE);
  return { ok: true };
}
