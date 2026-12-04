// Tests for the legacy-oracle simulation route.
//
// This route runs an engine whose inputs are fabricated from a hash of the
// match string (see lib/engine/context.ts:98-147). It is kept for historical
// comparison, but three properties must hold so it can never be mistaken for
// analysis:
//   1. every successful response is labelled as a simulation;
//   2. it does NOT persist to the `predictions` table (which real predictions
//      from /api/match share — a mixed list is indistinguishable to a reader);
//   3. it is rate limited, so an unauthenticated caller cannot loop it.

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  inserted: [] as Array<Record<string, unknown>>,
}));

// The route no longer imports the db at all. This mock exists to prove that:
// if a regression re-introduces a write, `insert` would be called and the
// assertion below fails rather than silently passing.
vi.mock("@/db", () => ({
  db: {
    insert: () => ({
      values: (v: Record<string, unknown>) => {
        mocks.inserted.push(v);
        return Promise.resolve(undefined);
      },
    }),
  },
}));

const { POST } = await import("./route");

const VALID = {
  match: "Arsenal vs Chelsea",
  league: "Premier League",
  date: "2026-12-02",
};

/** Each call needs a distinct IP: the limiter is keyed per client. */
let ipCounter = 0;
function post(body: unknown, ip?: string): Promise<Response> {
  ipCounter += 1;
  return POST(
    new Request("http://localhost:3000/api/oracle", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-forwarded-for": ip ?? `10.0.0.${ipCounter % 250}`,
      },
      body: JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  mocks.inserted.length = 0;
});

describe("POST /api/oracle — simulation labelling", () => {
  it("marks every successful response as a simulation", async () => {
    const res = await post(VALID);
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body.isSimulation).toBe(true);
    expect(body.simulationOnly).toBe(true);
    expect(body.engine).toBe("legacy-oracle-hash-simulator");
    expect(String(body.warning)).toMatch(/simulated\/fabricated inputs/i);
    expect(body.fabricatedFields).toContain("referee");
    expect(res.headers.get("X-Simulation")).toBe("true");
  });

  it("does NOT persist the fabricated result", async () => {
    await post(VALID);
    expect(mocks.inserted).toHaveLength(0);
  });

  it("still returns the engine payload so historical comparison keeps working", async () => {
    const res = await post(VALID);
    const body = (await res.json()) as Record<string, unknown>;
    // The engine result is spread, not replaced.
    expect(body).toHaveProperty("top1");
    expect(body).toHaveProperty("markets");
    expect(body).toHaveProperty("match");
  });
});

describe("POST /api/oracle — validation", () => {
  it("rejects a match without 'vs'", async () => {
    const res = await post({ ...VALID, match: "Arsenal" });
    expect(res.status).toBe(400);
  });

  it("rejects a malformed date", async () => {
    const res = await post({ ...VALID, date: "02-12-2026" });
    expect(res.status).toBe(400);
  });
});

describe("POST /api/oracle — rate limit", () => {
  it("allows 5 requests then returns 429 with Retry-After", async () => {
    const ip = "203.0.113.7";
    for (let i = 0; i < 5; i++) {
      const res = await post(VALID, ip);
      expect(res.status).toBe(200);
    }
    const blocked = await post(VALID, ip);
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("Retry-After")).toBeTruthy();

    const body = (await blocked.json()) as Record<string, unknown>;
    expect(body.isSimulation).toBe(true);
    expect(body.retryAfter).toBeGreaterThan(0);
  });

  it("limits per client, not globally", async () => {
    // Exhaust one IP.
    for (let i = 0; i < 6; i++) await post(VALID, "198.51.100.1");
    // A different IP is unaffected.
    const other = await post(VALID, "198.51.100.2");
    expect(other.status).toBe(200);
  });
});
