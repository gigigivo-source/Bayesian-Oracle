import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";

/**
 * Host circuit breaker.
 *
 * This is the change that took the cold fixture feed from 48.4s to 4.4s. It is
 * also the change most likely to cause a silent, hard-to-diagnose regression:
 * if it trips too eagerly a *working* source is skipped and the app shows an
 * empty feed that looks exactly like "no matches today". These tests pin both
 * directions — it must trip on a dead host, and it must NOT trip on an upstream
 * that answers with an HTTP error.
 */

const KEY_ENV = [
  "HTTP_HOST_FAILURE_THRESHOLD",
  "HTTP_HOST_OPEN_MS",
  "HTTP_TIMEOUT_MS",
  "HTTP_TOTAL_TIMEOUT_MS",
  "HTTP_LATENCY_BUDGET_MS",
  "HTTP_LATENCY_SAMPLES",
  "HTTP_HARD_TIMEOUT_MS",
] as const;
const saved = new Map<string, string | undefined>();

async function loadClient() {
  // Fresh module registry per test so the module-level breaker state resets.
  vi.resetModules();
  return await import("./httpClient");
}

describe("host circuit breaker", () => {
  beforeEach(() => {
    for (const k of KEY_ENV) {
      saved.set(k, process.env[k]);
      delete process.env[k];
    }
    process.env.HTTP_HOST_FAILURE_THRESHOLD = "5";
    process.env.HTTP_LATENCY_BUDGET_MS = "5000";
    process.env.HTTP_HOST_OPEN_MS = "60000";
    // Keep the retry ladder short in tests.
    // Most breaker cases return immediately; leave generous clock headroom so
    // parallel Vitest workers cannot turn a healthy mock response into a timeout.
    process.env.HTTP_TIMEOUT_MS = "5000";
    process.env.HTTP_TOTAL_TIMEOUT_MS = "5000";
    vi.useRealTimers();
  });

  afterEach(() => {
    for (const k of KEY_ENV) {
      const v = saved.get(k);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    vi.restoreAllMocks();
  });

  it("trips after the configured number of transport failures", async () => {
    const { resilientJson, hostBreakerSnapshot } = await loadClient();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ENOTFOUND"));

    // Each URL fails out its retries — each call is ONE transport failure.
    for (const path of ["a", "b", "c", "d"]) {
      expect(await resilientJson(`https://dead.example/${path}`, { retries: 0 })).toBeNull();
      expect(hostBreakerSnapshot()).toHaveLength(0);
    }
    expect(await resilientJson("https://dead.example/e", { retries: 0 })).toBeNull();

    const open = hostBreakerSnapshot();
    expect(open).toHaveLength(1);
    expect(open[0].host).toBe("dead.example");
    expect(open[0].failures).toBe(5);
  });

  it("stops dialling a tripped host and returns null immediately", async () => {
    const { resilientJson } = await loadClient();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ENOTFOUND"));

    for (const path of ["a", "b", "c", "d", "e"]) {
      await resilientJson(`https://dead.example/${path}`, { retries: 0 });
    }

    const callsBefore = fetchSpy.mock.calls.length;
    const result = await resilientJson("https://dead.example/c", { retries: 0 });

    expect(result).toBeNull();
    expect(fetchSpy.mock.calls.length).toBe(callsBefore); // no new dial
  });

  it("does not affect a different host", async () => {
    const { resilientJson } = await loadClient();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("dead.example")) throw new Error("ENOTFOUND");
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    for (const path of ["a", "b", "c", "d", "e"]) {
      await resilientJson(`https://dead.example/${path}`, { retries: 0 });
    }

    const alive = await resilientJson<{ ok: boolean }>("https://alive.example/x", { retries: 0 });
    expect(alive).toEqual({ ok: true });
  });

  it("does NOT trip on a host that answers with an HTTP error", async () => {
    // A 404/500 is a live host answering. Tripping here would hide real "no
    // fixtures for this competition" answers behind a false "host is down".
    const { resilientJson, hostBreakerSnapshot } = await loadClient();
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response("not found", { status: 404, headers: { "content-type": "text/plain" } }),
    );

    await resilientJson("https://empty.example/a", { retries: 0 });
    await resilientJson("https://empty.example/b", { retries: 0 });
    await resilientJson("https://empty.example/c", { retries: 0 });

    expect(hostBreakerSnapshot()).toHaveLength(0);
  });

  it("closes again once the host answers", async () => {
    const { resilientJson, hostBreakerSnapshot } = await loadClient();
    let dead = true;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      if (dead) throw new Error("ENOTFOUND");
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    for (const path of ["a", "b", "c", "d", "e"]) {
      await resilientJson(`https://flaky.example/${path}`, { retries: 0 });
    }
    expect(hostBreakerSnapshot()).toHaveLength(1);

    // Cool-down expires (simulated by resetting the module's open window).
    dead = false;
    process.env.HTTP_HOST_OPEN_MS = "0";
    const fresh = await loadClient();
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    const alive = await fresh.resilientJson<{ ok: boolean }>("https://flaky.example/c", { retries: 0 });
    expect(alive).toEqual({ ok: true });
    expect(spy).toHaveBeenCalled();
  });

  it("demotes a host that is alive but over the latency budget", async () => {
    // This is the phone-vs-sandbox difference. On a blocked network the host
    // FAILS and the failure breaker catches it. On a slow network it SUCCEEDS,
    // every time, just slowly — and without this the feed inherits that latency
    // once per request until the page times out.
    process.env.HTTP_LATENCY_BUDGET_MS = "50";
    process.env.HTTP_LATENCY_SAMPLES = "2";
    process.env.HTTP_TIMEOUT_MS = "5000";
    process.env.HTTP_TOTAL_TIMEOUT_MS = "5000";
    const { resilientJson, hostBreakerSnapshot } = await loadClient();

    let dials = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      dials++;
      await new Promise((r) => setTimeout(r, 80)); // slower than the budget
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    // Two slow-but-successful calls is enough to demote the host.
    await resilientJson("https://slow.example/a", { retries: 0 });
    await resilientJson("https://slow.example/b", { retries: 0 });

    const snapshot = hostBreakerSnapshot();
    expect(snapshot).toHaveLength(1);
    expect(snapshot[0].host).toBe("slow.example");
    expect(snapshot[0].reason).toBe("too-slow");

    // Third call is skipped outright — no dial, immediate null.
    const before = dials;
    expect(await resilientJson("https://slow.example/c", { retries: 0 })).toBeNull();
    expect(dials).toBe(before);
  });

  it("does not demote a host that answers within budget", async () => {
    // Constants are captured at module load, so env must be set first.
    process.env.HTTP_LATENCY_BUDGET_MS = "5000";
    process.env.HTTP_LATENCY_SAMPLES = "2";
    const { resilientJson, hostBreakerSnapshot } = await loadClient();

    // A Response body can only be read once — hand out a fresh one per call.
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );

    for (const p of ["a", "b", "c", "d"]) {
      await resilientJson(`https://fast.example/${p}`, { retries: 0 });
    }
    expect(hostBreakerSnapshot()).toHaveLength(0);
  });

  it("sorts a provider read from the same host", async () => {
    process.env.HTTP_LATENCY_BUDGET_MS = "50";
    process.env.HTTP_LATENCY_SAMPLES = "2";
    process.env.HTTP_TIMEOUT_MS = "5000";
    process.env.HTTP_TOTAL_TIMEOUT_MS = "5000";
    const { resilientJson, isHostSkippedForLatency } = await loadClient();

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 80));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await resilientJson("https://site.api.example.com/apis/a", { retries: 0 });
    await resilientJson("https://site.api.example.com/apis/b", { retries: 0 });

    expect(isHostSkippedForLatency("https://site.api.example.com/apis/c")).toBe(true);
    expect(isHostSkippedForLatency("https://other.example/x")).toBe(false);
  });

  it("gives ESPN 30 seconds, accepts a 3.2-second response, and reports its budget", async () => {
    process.env.HTTP_LATENCY_BUDGET_MS = "2500";
    process.env.HTTP_LATENCY_SAMPLES = "1";
    const { resilientJson, hostBreakerSnapshot, isHostSkippedForLatency, ESPN_REQUEST_BUDGET_MS } = await loadClient();
    expect(ESPN_REQUEST_BUDGET_MS).toBe(30_000);
    vi.useFakeTimers();
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 3_200));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const requests = ["a", "b", "c"].map((path) =>
      resilientJson(`https://site.api.espn.com/apis/${path}`, { retries: 0 }),
    );
    await vi.advanceTimersByTimeAsync(3_200);
    await expect(Promise.all(requests)).resolves.toEqual([
      { ok: true }, { ok: true }, { ok: true },
    ]);

    expect(infoSpy).toHaveBeenCalledWith(expect.stringContaining("budget 30000ms"));
    expect(isHostSkippedForLatency("https://site.api.espn.com/apis/next")).toBe(false);
    expect(hostBreakerSnapshot().filter((entry) => entry.host === "site.api.espn.com")).toHaveLength(0);
  });

  it("caps non-ESPN at 15 seconds while ESPN can use its full 30-second ceiling", async () => {
    process.env.HTTP_TIMEOUT_MS = "15000";
    process.env.HTTP_TOTAL_TIMEOUT_MS = "15000";
    const { resilientJson } = await loadClient();
    vi.useFakeTimers();
    let notifyEspnStarted!: () => void;
    const espnStarted = new Promise<void>((resolve) => { notifyEspnStarted = resolve; });
    let notifyOtherStarted!: () => void;
    const otherStarted = new Promise<void>((resolve) => { notifyOtherStarted = resolve; });
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => new Promise((_resolve, reject) => {
      const url = String(input);
      if (url.includes("espn.com")) notifyEspnStarted();
      else notifyOtherStarted();
      (init as RequestInit | undefined)?.signal?.addEventListener("abort", () => {
        reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
      }, { once: true });
    }));

    let espnSettled = false;
    const espnRequest = resilientJson("https://site.api.espn.com/slow", {
      retries: 0,
      timeoutMs: 40_000,
      totalTimeoutMs: 40_000,
    }).then((result) => { espnSettled = true; return result; });
    await espnStarted;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(espnSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(espnRequest).resolves.toBeNull();

    let otherSettled = false;
    const otherRequest = resilientJson("https://v3.football.api-sports.io/slow", {
      retries: 0,
      timeoutMs: 40_000,
      totalTimeoutMs: 40_000,
    }).then((result) => { otherSettled = true; return result; });
    await otherStarted;
    await vi.advanceTimersByTimeAsync(14_999);
    expect(otherSettled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(otherRequest).resolves.toBeNull();
  });

  it("uses a 5-second transport cooldown for ESPN", async () => {
    const { resilientJson, hostBreakerSnapshot } = await loadClient();
    vi.useFakeTimers();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ENOTFOUND"));

    for (const path of ["a", "b", "c", "d", "e"]) {
      await resilientJson(`https://site.api.espn.com/apis/${path}`, { retries: 0 });
    }
    expect(hostBreakerSnapshot()).toMatchObject([
      { host: "site.api.espn.com", reason: "unreachable", openForSeconds: 5 },
    ]);

    const callsBefore = fetchSpy.mock.calls.length;
    expect(await resilientJson("https://site.api.espn.com/apis/c", { retries: 0 })).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(callsBefore);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await resilientJson("https://site.api.espn.com/apis/d", { retries: 0 })).toBeNull();
    expect(fetchSpy).toHaveBeenCalledTimes(callsBefore + 1);
  });

  it("counts a TIMEOUT as a failure (it did not, and that disabled the breaker)", async () => {
    // The bug: `return null` inside the try block bypassed the bookkeeping, so
    // a host could time out forever without ever being counted. Every exit path
    // must record.
    process.env.HTTP_HARD_TIMEOUT_MS = "40";
    process.env.HTTP_TIMEOUT_MS = "40";
    process.env.HTTP_TOTAL_TIMEOUT_MS = "200";
    const { resilientJson, hostBreakerSnapshot } = await loadClient();

    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          // Honour the abort signal so this behaves like a real slow upstream.
          const signal = (init as RequestInit | undefined)?.signal;
          signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        }),
    );

    // Each call records one failure — not zero, which is what used to happen.
    for (const path of ["a", "b", "c", "d"]) {
      expect(await resilientJson(`https://slow.example/${path}`, { retries: 0 })).toBeNull();
      expect(hostBreakerSnapshot()).toHaveLength(0);
    }
    expect(await resilientJson("https://slow.example/e", { retries: 0 })).toBeNull();

    const open = hostBreakerSnapshot();
    expect(open).toHaveLength(1);
    expect(open[0].host).toBe("slow.example");
    expect(open[0].reason).toBe("unreachable");
  });

  it("never leaves a failure unrecorded when the clock runs out mid-call", async () => {
    // Every exit path must record. This covers the path where the total budget
    // is exhausted: the request used its whole allowance and returned nothing,
    // which is exactly what the breaker should remember.
    process.env.HTTP_TOTAL_TIMEOUT_MS = "1";
    const { resilientJson, hostBreakerSnapshot } = await loadClient();

    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) =>
        new Promise((_resolve, reject) => {
          const signal = (init as RequestInit | undefined)?.signal;
          signal?.addEventListener("abort", () =>
            reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
          );
        }),
    );

    for (const path of ["a", "b", "c", "d", "e"]) {
      await resilientJson(`https://expired.example/${path}`, { retries: 0, totalTimeoutMs: 1 });
    }

    expect(hostBreakerSnapshot()).toMatchObject([
      { host: "expired.example", reason: "unreachable", failures: 5 },
    ]);
  });

  it("resetHostBreakers clears state for tests and diagnostics", async () => {
    const { resilientJson, hostBreakerSnapshot, resetHostBreakers } = await loadClient();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ENOTFOUND"));

    for (const path of ["a", "b", "c", "d", "e"]) {
      await resilientJson(`https://dead.example/${path}`, { retries: 0 });
    }
    expect(hostBreakerSnapshot().length).toBeGreaterThan(0);

    resetHostBreakers();
    expect(hostBreakerSnapshot()).toHaveLength(0);
  });
});
