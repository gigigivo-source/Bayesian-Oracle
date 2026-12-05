// The proof-based setup action has a deliberately narrow contract. The
// bootstrap action only mints a cookie for loopback requests in development;
// its host/environment gates are covered separately below.
//
//   · no key            → reports `disabled`, sets nothing
//   · wrong key         → reports `wrong-key`, sets nothing
//   · right key         → sets httpOnly + sameSite=strict + secure-in-prod
//   · no APP_SECRET     → reports `unconfigured`, sets nothing
//   · NEXT_PUBLIC_ copy → refuses, because that value is already in the bundle
//
// A regression in any of those either breaks the write buttons for everyone or
// hands a credential to someone who did not prove anything.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const jar = vi.hoisted(() => ({
  set: vi.fn(),
  get: vi.fn(),
  delete: vi.fn(),
}));
const requestHeaders = vi.hoisted(() => ({
  host: "localhost:3000",
  forwardedHost: "",
}));

vi.mock("next/headers", () => ({
  cookies: async () => jar,
  headers: async () =>
    new Headers({
      host: requestHeaders.host,
      ...(requestHeaders.forwardedHost
        ? { "x-forwarded-host": requestHeaders.forwardedHost }
        : {}),
    }),
}));

import { armAction, armStatus, bootstrapAuthAction, disarmAction } from "./auth";
import { appAuthCookieToken, APP_AUTH_COOKIE } from "@/lib/apiAuth";

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  jar.set.mockReset();
  jar.get.mockReset();
  jar.delete.mockReset();
  requestHeaders.host = "localhost:3000";
  requestHeaders.forwardedHost = "";
  delete process.env.APP_SECRET;
  delete process.env.NEXT_PUBLIC_APP_SECRET;
  vi.unstubAllEnvs();
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.unstubAllEnvs();
});

describe("bootstrapAuthAction — local automatic setup", () => {
  it("arms localhost on app load in development without exposing the secret", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    vi.stubEnv("NODE_ENV", "development");

    const res = await bootstrapAuthAction();
    expect(res).toEqual({ armed: true, protected: true });
    expect(jar.set).toHaveBeenCalledTimes(1);
    const [name, value, options] = jar.set.mock.calls[0] as [
      string,
      string,
      Record<string, unknown>,
    ];
    expect(name).toBe(APP_AUTH_COOKIE);
    expect(value).toBe(appAuthCookieToken("app-secret"));
    expect(value).not.toContain("app-secret");
    expect(options).toMatchObject({
      httpOnly: true,
      sameSite: "strict",
      secure: false,
      path: "/",
    });
  });

  it("does not mint a credential for a non-loopback host", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    vi.stubEnv("NODE_ENV", "development");
    requestHeaders.host = "app.example.com";

    expect(await bootstrapAuthAction()).toEqual({ armed: false, protected: true });
    expect(jar.set).not.toHaveBeenCalled();
  });

  it("does not trust a public forwarded host even when Host says localhost", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    vi.stubEnv("NODE_ENV", "development");
    requestHeaders.forwardedHost = "app.example.com";

    expect(await bootstrapAuthAction()).toEqual({ armed: false, protected: true });
    expect(jar.set).not.toHaveBeenCalled();
  });

  it("rejects a forwarded-host list containing a non-loopback host", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    vi.stubEnv("NODE_ENV", "development");
    requestHeaders.forwardedHost = "localhost:3000, app.example.com";

    expect(await bootstrapAuthAction()).toEqual({ armed: false, protected: true });
    expect(jar.set).not.toHaveBeenCalled();
  });

  it("does not let a forwarded localhost value override a public Host", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    vi.stubEnv("NODE_ENV", "development");
    requestHeaders.host = "app.example.com";
    requestHeaders.forwardedHost = "localhost:3000";

    expect(await bootstrapAuthAction()).toEqual({ armed: false, protected: true });
    expect(jar.set).not.toHaveBeenCalled();
  });

  it("never auto-arms in production, including on localhost", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    vi.stubEnv("NODE_ENV", "production");

    expect(await bootstrapAuthAction()).toEqual({ armed: false, protected: true });
    expect(jar.set).not.toHaveBeenCalled();
  });

  it("leaves an already-armed cookie unchanged", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    vi.stubEnv("NODE_ENV", "development");
    jar.get.mockReturnValue({ value: appAuthCookieToken("app-secret") });

    expect(await bootstrapAuthAction()).toEqual({ armed: true, protected: true });
    expect(jar.set).not.toHaveBeenCalled();
  });

  it("does nothing when APP_SECRET is not configured", async () => {
    expect(await bootstrapAuthAction()).toEqual({ armed: false, protected: false });
    expect(jar.set).not.toHaveBeenCalled();
  });
});

describe("armAction — refuses to issue a credential without proof", () => {
  it("reports `disabled` and sets nothing when called with no key", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    const res = await armAction();
    expect(res).toEqual({ ok: false, reason: "disabled" });
    expect(jar.set).not.toHaveBeenCalled();
  });

  it("rejects a wrong key without setting a cookie", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    const res = await armAction("nope");
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("wrong-key");
    expect(jar.set).not.toHaveBeenCalled();
  });

  it("rejects a prefix of the real key", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    const res = await armAction("app");
    expect(res.reason).toBe("wrong-key");
    expect(jar.set).not.toHaveBeenCalled();
  });

  it("reports `unconfigured` when APP_SECRET is absent", async () => {
    const res = await armAction("anything");
    expect(res.reason).toBe("unconfigured");
    expect(res.error).toContain("APP_SECRET");
    expect(jar.set).not.toHaveBeenCalled();
  });

  it("refuses when NEXT_PUBLIC_APP_SECRET is set, even with the right key", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    vi.stubEnv("NEXT_PUBLIC_APP_SECRET", "app-secret");
    const res = await armAction("app-secret");
    expect(res.ok).toBe(false);
    expect(res.error).toContain("NEXT_PUBLIC_APP_SECRET");
    expect(jar.set).not.toHaveBeenCalled();
  });
});

describe("armAction — issues the cookie on a valid key", () => {
  it("sets the derived token, never the secret itself", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    const res = await armAction("app-secret");
    expect(res.ok).toBe(true);
    expect(jar.set).toHaveBeenCalledTimes(1);

    const [name, value] = jar.set.mock.calls[0] as [string, string, unknown];
    expect(name).toBe(APP_AUTH_COOKIE);
    expect(value).toBe(appAuthCookieToken("app-secret"));
    expect(value).not.toContain("app-secret");
  });

  it("sets httpOnly, sameSite=strict and path=/", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    await armAction("app-secret");
    const [, , opts] = jar.set.mock.calls[0] as [string, string, Record<string, unknown>];
    expect(opts.httpOnly).toBe(true);
    expect(opts.sameSite).toBe("strict");
    expect(opts.path).toBe("/");
    expect(typeof opts.maxAge).toBe("number");
  });

  it("sets secure only in production (http LAN/dev would drop a Secure cookie)", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");

    vi.stubEnv("NODE_ENV", "production");
    await armAction("app-secret");
    expect((jar.set.mock.calls[0]![2] as Record<string, unknown>).secure).toBe(true);

    jar.set.mockReset();
    vi.stubEnv("NODE_ENV", "development");
    await armAction("app-secret");
    expect((jar.set.mock.calls[0]![2] as Record<string, unknown>).secure).toBe(false);
  });

  it("accepts the key with surrounding whitespace", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    const res = await armAction("  app-secret\n");
    expect(res.ok).toBe(true);
  });
});

describe("armStatus", () => {
  it("reports unprotected when APP_SECRET is unset (guard is a no-op there)", async () => {
    expect(await armStatus()).toEqual({ armed: false, protected: false });
  });

  it("reports protected but unarmed with no cookie", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    jar.get.mockReturnValue(undefined);
    expect(await armStatus()).toEqual({ armed: false, protected: true });
  });

  it("reports armed for the matching token", async () => {
    vi.stubEnv("APP_SECRET", "app-secret");
    jar.get.mockReturnValue({ value: appAuthCookieToken("app-secret") });
    expect(await armStatus()).toEqual({ armed: true, protected: true });
  });

  it("reports unarmed for a stale token after a secret rotation", async () => {
    vi.stubEnv("APP_SECRET", "rotated");
    jar.get.mockReturnValue({ value: appAuthCookieToken("app-secret") });
    expect((await armStatus()).armed).toBe(false);
  });
});

describe("disarmAction", () => {
  it("deletes the cookie", async () => {
    await disarmAction();
    expect(jar.delete).toHaveBeenCalledWith(APP_AUTH_COOKIE);
  });
});
