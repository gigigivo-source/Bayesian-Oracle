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
// The guard (`isAuthorizedApp`) accepts that derivation as a credential. The
// browser holds something it cannot use anywhere else and cannot reverse.
//
// This is NOT a login flow. There is no user table and no session store; the
// "session" is possession of the derivation, and rotating APP_SECRET expires
// every cookie that was ever issued. That is the right scope for a
// single-operator app, and it avoids the schema change Step 6 ruled out.

import { cookies } from "next/headers";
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

/**
 * Issue the httpOnly cookie when the caller proves it may.
 *
 * The proof is `setupKey`, compared to APP_SECRET with the same constant-time
 * primitive the routes use. The browser never needs this value: the page calls
 * `armAction()` with no argument, and the action reports `disabled`.
 *
 * WHY THERE IS NO ZERO-CLICK PATH.
 *
 * An earlier draft armed the cookie automatically on app load. It cannot work
 * here. `secure: true` is required in production (this app deploys to Vercel),
 * and browsers refuse to store a `Secure` cookie that arrives over plain HTTP.
 * So on http://localhost or a Termux http://<lan-ip>:3000, the automatic path
 * would set a cookie the browser silently drops — the UI would look fine and
 * every write would 401. Worse, in production a zero-click arm endpoint would
 * be a public route that hands a working credential to any unauthenticated
 * caller, making the whole lockdown cosmetic. Requiring the key removes both
 * failures at the cost of one one-time entry on the device.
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
  if (token.length === 0) return { armed: false, protected: true };
  return { armed: safeEqual(token, appAuthCookieToken(secret)), protected: true };
}

/** Clear the cookie. Used by the setup page's "disarm" control. */
export async function disarmAction(): Promise<{ ok: true }> {
  const jar = await cookies();
  jar.delete(APP_AUTH_COOKIE);
  return { ok: true };
}
