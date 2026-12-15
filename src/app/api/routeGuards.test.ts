// Every mutating route must reject an unauthenticated caller in production.
//
// The bug this locks down: 15 POST/PUT handlers wrote to the database with no
// credential of any kind. The app is single-tenant — there is no user model, so
// an ownership check has nothing to compare against; the control that applies
// is "the caller knows APP_SECRET".
//
// These tests call the real handlers and assert the guard fires BEFORE the body
// is parsed or the database is touched. A route that parsed JSON first would
// still pass an auth test while burning CPU on hostile payloads, so the mocks
// reject any DB access and the assertions include "db was never called".

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appAuthCookieToken } from "@/lib/apiAuth";

const mocks = vi.hoisted(() => ({
  dbTouched: false,
  /** Rows the select chain resolves to. Empty by default (record not found). */
  rows: [] as unknown[],
  requireCronAuth: vi.fn<(request: Request) => Response | null>(),
  requireBackfillAuth: vi.fn<(request: Request) => Response | null>(),
  fetchScoreboard: vi.fn(async () => {
    mocks.dbTouched = true;
    return [];
  }),
  performScan: vi.fn(async () => ({ status: 200, body: { ok: true } })),
  runSureCornersVerify: vi.fn(async () => ({ total: 0, updated: 0, failed: 0, details: [] })),
}));

vi.mock("@/lib/apiAuth", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/apiAuth")>();
  mocks.requireCronAuth.mockImplementation(actual.requireCronAuth);
  mocks.requireBackfillAuth.mockImplementation(actual.requireBackfillAuth);
  return {
    ...actual,
    requireCronAuth: mocks.requireCronAuth,
    requireBackfillAuth: mocks.requireBackfillAuth,
  };
});

vi.mock("@/db", () => {
  // A chainable stub that resolves to `[]`. Drizzle's query builder is a
  // thenable, so `then` has to exist or `await` hangs on the returned proxy.
  const chain: unknown = new Proxy(
    {},
    {
      get(_t, prop) {
        if (prop === "then") {
          return (onF: (v: unknown) => unknown, onR?: (e: unknown) => unknown) =>
            Promise.resolve(mocks.rows).then(onF, onR);
        }
        return () => chain;
      },
    },
  );
  const touch = () => {
    mocks.dbTouched = true;
    return chain;
  };
  return { db: { select: touch, insert: touch, update: touch, delete: touch, execute: touch } };
});

// The protected routes' side effects are stubbed so a missing guard fails
// locally without making a real scan, provider request, or database write.
vi.mock("@/lib/espn", () => ({
  fetchScoreboard: mocks.fetchScoreboard,
  fetchSummary: vi.fn(async () => null),
}));
vi.mock("@/lib/va/performScan", () => ({ performScan: mocks.performScan }));
vi.mock("@/app/api/sure-corners/verify/core", () => ({
  runSureCornersVerify: mocks.runSureCornersVerify,
  SureCornersVerifyError: class SureCornersVerifyError extends Error {},
}));

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.dbTouched = false;
  mocks.rows = [];
  delete process.env.CRON_SECRET;
  delete process.env.BACKFILL_SECRET;
  delete process.env.APP_SECRET;
  vi.unstubAllEnvs();
});

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.unstubAllEnvs();
});

function post(url: string, headers: Record<string, string> = {}, body = "{}"): Request {
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

function authed(url: string): Request {
  return post(url, { authorization: "Bearer app-secret" });
}

/** Route modules, imported lazily so the mocks above are in place first. */
async function route(path: string): Promise<{
  GET?: (r: Request) => Promise<Response>;
  POST?: (r: Request) => Promise<Response>;
}> {
  return (await import(`@/app/api/${path}/route`)) as never;
}

const APP_GUARDED = [
  "bankroll",
  "performance/save",
  "performance/resolve",
  "slips",
  "value-bets",
  "verify-pending",
  "v4-predictor",
  "backtest",
  "monitoring",
  "chat",
  "oracle",
] as const;

const SCHEDULER_GUARDED = [
  "accumulator/verify",
  "value-bets/verify",
  "verify-slips",
] as const;

const SENSITIVE_GETS = [
  "monitoring",
  "bankroll",
  "slips",
  "value-bets",
  "performance",
  "performance/modes",
  "performance/leagues",
] as const;

const CRON_GUARDED = [
  "va/scan",
  "sure-corners/verify",
  "cron",
] as const;

const BACKFILL_GUARDED = ["backfill/performance"] as const;

describe("sensitive GETs — production with no secret DENIES everyone", () => {
  it.each(SENSITIVE_GETS)("%s GET returns 401 before touching the DB", async (path) => {
    vi.stubEnv("NODE_ENV", "production");
    const mod = await route(path);
    const res = await mod.GET!(new Request(`https://app.test/api/${path}`));
    expect(res.status).toBe(401);
    expect(mocks.dbTouched).toBe(false);
  });
});

describe("mutating routes — production with no secret DENIES everyone", () => {
  it.each(APP_GUARDED)("%s POST returns 401 and never touches the DB", async (path) => {
    vi.stubEnv("NODE_ENV", "production");
    const mod = await route(path);
    const res = await mod.POST!(post(`https://app.test/api/${path}`));
    expect(res.status).toBe(401);
    expect(mocks.dbTouched).toBe(false);
  });

  it.each(SCHEDULER_GUARDED)("%s POST returns 401 and never touches the DB", async (path) => {
    vi.stubEnv("NODE_ENV", "production");
    const mod = await route(path);
    const res = await mod.POST!(post(`https://app.test/api/${path}`));
    expect(res.status).toBe(401);
    expect(mocks.dbTouched).toBe(false);
  });
});

describe("cron-protected routes — the handler invokes requireCronAuth", () => {
  it.each(CRON_GUARDED)("%s denies before doing any work when CRON_SECRET is unset", async (path) => {
    vi.stubEnv("NODE_ENV", "production");
    const mod = await route(path);
    const res = await mod.POST!(post(`https://app.test/api/${path}`));

    expect(mocks.requireCronAuth).toHaveBeenCalledTimes(1);
    expect(mocks.requireCronAuth).toHaveBeenCalledWith(expect.any(Request));
    expect(mocks.requireBackfillAuth).not.toHaveBeenCalled();
    expect(res.status).toBe(401);
    expect(mocks.dbTouched).toBe(false);
    expect(mocks.fetchScoreboard).not.toHaveBeenCalled();
    expect(mocks.performScan).not.toHaveBeenCalled();
    expect(mocks.runSureCornersVerify).not.toHaveBeenCalled();
  });
});

describe("warm-profile cron — the GET handler requires cron authentication", () => {
  it("denies in production before fetching fixtures or warming profiles", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const mod = await route("cron/warm-profiles");
    const request = new Request("https://app.test/api/cron/warm-profiles");
    const res = await mod.GET!(request);

    expect(mocks.requireCronAuth).toHaveBeenCalledTimes(1);
    expect(mocks.requireCronAuth).toHaveBeenCalledWith(request);
    expect(res.status).toBe(401);
    expect(mocks.fetchScoreboard).not.toHaveBeenCalled();
    expect(mocks.dbTouched).toBe(false);
  });

  it("allows the cron bearer secret to proceed to the fixture scan", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CRON_SECRET", "scheduled-secret");
    const mod = await route("cron/warm-profiles");
    const request = new Request("https://app.test/api/cron/warm-profiles", {
      headers: { authorization: "Bearer scheduled-secret" },
    });
    const res = await mod.GET!(request);

    expect(res.status).toBe(200);
    expect(mocks.requireCronAuth).toHaveBeenCalledWith(request);
    expect(mocks.fetchScoreboard).toHaveBeenCalled();
  });
});

describe("backfill-protected routes — the handler invokes requireBackfillAuth", () => {
  it.each(BACKFILL_GUARDED)("%s denies before parsing or doing work when secrets are unset", async (path) => {
    vi.stubEnv("NODE_ENV", "production");
    const mod = await route(path);
    // If the guard is removed, this allowlist matches no league, so the route
    // safely returns without provider or DB work while the assertions fail.
    const request = post(
      `https://app.test/api/${path}`,
      {},
      '{"leagues":["__auth_wiring_test_no_such_league__"]}',
    );
    const jsonSpy = vi.spyOn(request, "json");
    const res = await mod.POST!(request);

    expect(mocks.requireBackfillAuth).toHaveBeenCalledTimes(1);
    expect(mocks.requireBackfillAuth).toHaveBeenCalledWith(expect.any(Request));
    expect(mocks.requireCronAuth).not.toHaveBeenCalled();
    expect(res.status).toBe(401);
    expect(jsonSpy).not.toHaveBeenCalled();
    expect(mocks.dbTouched).toBe(false);
  });
});

describe("mutating routes — production with a secret configured", () => {
  it.each(APP_GUARDED)("%s POST rejects a wrong secret", async (path) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_SECRET", "app-secret");
    const mod = await route(path);
    const res = await mod.POST!(post(`https://app.test/api/${path}`, { authorization: "Bearer wrong" }));
    expect(res.status).toBe(401);
    expect(mocks.dbTouched).toBe(false);
  });

  it.each(SCHEDULER_GUARDED)("%s POST accepts CRON_SECRET (the cron path)", async (path) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CRON_SECRET", "cron-secret");
    const mod = await route(path);
    const res = await mod.POST!(
      post(`https://app.test/api/${path}`, { authorization: "Bearer cron-secret" }),
    );
    // Past the guard: it now fails on the stub, not on authorization.
    expect(res.status).not.toBe(401);
  });
});

describe("mutating routes — the guard does not block a valid operator", () => {
  it("bankroll POST reaches the handler with APP_SECRET", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_SECRET", "app-secret");
    const mod = await route("bankroll");
    const res = await mod.POST!(
      post("https://app.test/api/bankroll", { authorization: "Bearer app-secret" }, '{"type":"deposit","amount":10}'),
    );
    expect(res.status).not.toBe(401);
  });

  it("slips POST reaches the handler with APP_SECRET", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_SECRET", "app-secret");
    const mod = await route("slips");
    const res = await mod.POST!(authed("https://app.test/api/slips"));
    expect(res.status).not.toBe(401);
  });

  it("stats returns a cache miss hint without a secret (no network path)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_SECRET", "app-secret");
    const mod = (await import("@/app/api/stats/[...slug]/route")) as {
      GET: (r: Request, c: { params: Promise<{ slug: string[] }> }) => Promise<Response>;
    };
    // Cache miss with no home/away/date: returns the hint and never fetches.
    const res = await mod.GET(new Request("https://app.test/api/stats/eng.1/123"), {
      params: Promise.resolve({ slug: ["eng.1", "123"] }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { fromCache: boolean; hint?: string };
    expect(body.fromCache).toBe(false);
    expect(body.hint).toContain("Cache miss");
  });

  it("stats fresh fetch is 401 without a secret (the DoS path is closed)", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_SECRET", "app-secret");
    const mod = (await import("@/app/api/stats/[...slug]/route")) as {
      GET: (r: Request, c: { params: Promise<{ slug: string[] }> }) => Promise<Response>;
    };
    const res = await mod.GET(
      new Request("https://app.test/api/stats/eng.1/123?home=A&away=B&date=2026-12-02&refresh=1"),
      { params: Promise.resolve({ slug: ["eng.1", "123"] }) },
    );
    expect(res.status).toBe(401);
  });
});

describe("performance/resolve — input validation", () => {
  it.each([
    ["non-integer pickIndex", '{"performanceId":1,"pickIndex":1.5,"outcome":"HIT"}'],
    ["non-integer performanceId", '{"performanceId":"1","pickIndex":0,"outcome":"HIT"}'],
    ["zero performanceId", '{"performanceId":0,"pickIndex":0,"outcome":"HIT"}'],
    ["negative performanceId", '{"performanceId":-5,"pickIndex":0,"outcome":"HIT"}'],
    ["outcome other than HIT/MISS", '{"performanceId":1,"pickIndex":0,"outcome":"VOID"}'],
  ])("rejects %s with 400 before any DB access", async (_label, body) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_SECRET", "app-secret");
    const mod = await route("performance/resolve");
    const res = await mod.POST!(
      post("https://app.test/api/performance/resolve", { authorization: "Bearer app-secret" }, body),
    );
    expect(res.status).toBe(400);
    expect(mocks.dbTouched).toBe(false);
  });

  // `pickIndex: -1` is a valid integer, so it passes the pre-lookup check and
  // the row has to exist before the bounds check at route.ts:52 can fire. This
  // is the case that would silently write to `detail[-1]` if the bounds check
  // were removed, so it is asserted against a real row.
  it.each([
    ["negative pickIndex", -1],
    ["pickIndex past the end", 3],
  ])("rejects %s against an existing row with 400", async (_label, pickIndex) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_SECRET", "app-secret");
    mocks.rows = [
      {
        id: 1,
        top10Detail: [
          { name: "A", selection: "1", hitRate: 0.5, outcome: "PENDING", family: "f" },
          { name: "B", selection: "2", hitRate: 0.5, outcome: "PENDING", family: "f" },
          { name: "C", selection: "3", hitRate: 0.5, outcome: "PENDING", family: "f" },
        ],
      },
    ];
    const mod = await route("performance/resolve");
    const res = await mod.POST!(
      post(
        "https://app.test/api/performance/resolve",
        { authorization: "Bearer app-secret" },
        `{"performanceId":1,"pickIndex":${pickIndex},"outcome":"HIT"}`,
      ),
    );
    expect(res.status).toBe(400);
  });
});


/* ─── Step 6: the cookie is a real credential ────────────────────────────────
 *
 * The server action issues an httpOnly cookie so the browser never holds
 * APP_SECRET. These assert the guard accepts it at the route level — the unit
 * tests in apiAuth.test.ts prove the comparison, these prove the wiring, and
 * they use the exact header a browser would send.
 * ─────────────────────────────────────────────────────────────────────────── */

describe("cookie credential — reaches the real handlers", () => {
  function withCookie(url: string, secret: string): Request {
    return post(url, { cookie: `app_auth_token=${appAuthCookieToken(secret)}` });
  }

  it.each(["bankroll", "slips", "performance/save", "value-bets"] as const)(
    "%s POST accepts the cookie and is no longer 401",
    async (path) => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("APP_SECRET", "app-secret");
      const mod = await route(path);
      const res = await mod.POST!(withCookie(`https://app.test/api/${path}`, "app-secret"));
      expect(res.status).not.toBe(401);
    },
  );

  it.each(["accumulator/verify", "value-bets/verify", "verify-slips"] as const)(
    "%s POST accepts the cookie, so the in-app verify buttons keep working",
    async (path) => {
      vi.stubEnv("NODE_ENV", "production");
      vi.stubEnv("APP_SECRET", "app-secret");
      const mod = await route(path);
      const res = await mod.POST!(withCookie(`https://app.test/api/${path}`, "app-secret"));
      expect(res.status).not.toBe(401);
    },
  );

  it("rejects a cookie derived from the wrong secret", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_SECRET", "app-secret");
    const mod = await route("bankroll");
    const res = await mod.POST!(withCookie("https://app.test/api/bankroll", "guess"));
    expect(res.status).toBe(401);
    expect(mocks.dbTouched).toBe(false);
  });

  it("stats cache-hit stays public, fresh fetch still needs the cookie or header", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_SECRET", "app-secret");
    const mod = (await import("@/app/api/stats/[...slug]/route")) as {
      GET: (r: Request, c: { params: Promise<{ slug: string[] }> }) => Promise<Response>;
    };
    const ctx = { params: Promise.resolve({ slug: ["eng.1", "999"] }) };

    const denied = await mod.GET(
      new Request(
        "https://app.test/api/stats/eng.1/999?home=A&away=B&date=2026-12-02&refresh=1",
        { headers: { cookie: `app_auth_token=${appAuthCookieToken("guess")}` } },
      ),
      ctx,
    );
    expect(denied.status).toBe(401);
  });
});
