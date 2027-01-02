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
    process.env.HTTP_HOST_FAILURE_THRESHOLD = "2";
    process.env.HTTP_LATENCY_BUDGET_MS = "5000";
    process.env.HTTP_HOST_OPEN_MS = "60000";
    // Keep the retry ladder short in tests.
    process.env.HTTP_TIMEOUT_MS = "50";
    process.env.HTTP_TOTAL_TIMEOUT_MS = "200";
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

    // First URL fails out its retries — that is ONE transport failure.
    expect(await resilientJson("https://dead.example/a", { retries: 0 })).toBeNull();
    expect(await resilientJson("https://dead.example/b", { retries: 0 })).toBeNull();

    const open = hostBreakerSnapshot();
    expect(open).toHaveLength(1);
    expect(open[0].host).toBe("dead.example");
    expect(open[0].failures).toBeGreaterThanOrEqual(2);
  });

  it("bounds an abort-ignoring fetch and records diagnostic pending work", async () => {
    const { resilientJsonWithOutcome } = await loadClient();
    const { diagnosticObservations, runDiagnosticReadOnly } = await import("./diagnosticReadOnly");
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<never>(() => undefined));

    await runDiagnosticReadOnly("live", async () => {
      await expect(resilientJsonWithOutcome("https://slow.example/a", {
        retries: 0,
        timeoutMs: 10,
        totalTimeoutMs: 50,
      })).resolves.toEqual({ kind: "transport-error", data: null });
      expect(diagnosticObservations()).toContainEqual(expect.objectContaining({
        kind: "diagnostic.background",
        data: expect.objectContaining({ label: "http-client", status: "pending", reason: "timeout" }),
      }));
    });
  });

  it("clears diagnostic pending when an abort-ignoring fetch later settles", async () => {
    const { resilientJsonWithOutcome } = await loadClient();
    const {
      countPendingDiagnosticBackgroundWork,
      diagnosticObservations,
      runDiagnosticReadOnly,
      waitForDiagnosticBackgroundWork,
    } = await import("./diagnosticReadOnly");
    let resolveFetch!: (response: Response) => void;
    vi.spyOn(globalThis, "fetch").mockImplementation(() => new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    }));

    await runDiagnosticReadOnly("live", async () => {
      await expect(resilientJsonWithOutcome("https://slow.example/a", {
        retries: 0,
        timeoutMs: 10,
        totalTimeoutMs: 50,
      })).resolves.toEqual({ kind: "transport-error", data: null });
      expect(countPendingDiagnosticBackgroundWork()).toBe(1);

      resolveFetch(new Response('{"ok":true}', { status: 200 }));
      await expect(waitForDiagnosticBackgroundWork(100)).resolves.toBe(true);
      expect(countPendingDiagnosticBackgroundWork()).toBe(0);
      expect(diagnosticObservations()).toContainEqual(expect.objectContaining({
        kind: "diagnostic.background",
        data: expect.objectContaining({ label: "http-client", status: "settled" }),
      }));
    });
  });

  it("tracks a JSON body that settles after the attempt deadline", async () => {
    const { resilientJsonWithOutcome } = await loadClient();
    const {
      countPendingDiagnosticBackgroundWork,
      runDiagnosticReadOnly,
      waitForDiagnosticBackgroundWork,
    } = await import("./diagnosticReadOnly");
    let resolveJson!: (value: unknown) => void;
    vi.spyOn(globalThis, "fetch").mockResolvedValue({
      ok: true,
      status: 200,
      json: () => new Promise((resolve) => { resolveJson = resolve; }),
    } as unknown as Response);

    await runDiagnosticReadOnly("live", async () => {
      await expect(resilientJsonWithOutcome("https://slow.example/body", {
        retries: 0,
        timeoutMs: 10,
        totalTimeoutMs: 50,
      })).resolves.toEqual({ kind: "transport-error", data: null });
      expect(countPendingDiagnosticBackgroundWork()).toBe(1);

      resolveJson({ ok: true });
      await expect(waitForDiagnosticBackgroundWork(100)).resolves.toBe(true);
      expect(countPendingDiagnosticBackgroundWork()).toBe(0);
    });
  });

  it("stops dialling a tripped host and returns null immediately", async () => {
    const { resilientJson } = await loadClient();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ENOTFOUND"));

    await resilientJson("https://dead.example/a", { retries: 0 });
    await resilientJson("https://dead.example/b", { retries: 0 });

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

    await resilientJson("https://dead.example/a", { retries: 0 });
    await resilientJson("https://dead.example/b", { retries: 0 });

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

  it("distinguishes successful JSON null from transport and permanent HTTP errors", async () => {
    const { resilientJsonWithOutcome } = await loadClient();
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("transport.example")) throw new Error("ENOTFOUND");
      if (url.includes("missing.example")) {
        return new Response("not found", { status: 404 });
      }
      return new Response("null", { status: 200, headers: { "content-type": "application/json" } });
    });

    await expect(resilientJsonWithOutcome("https://empty-body.example/null", { retries: 0 }))
      .resolves.toEqual({ kind: "response", data: null });
    await expect(resilientJsonWithOutcome("https://missing.example/profile", { retries: 0 }))
      .resolves.toEqual({ kind: "http-error", data: null });
    await expect(resilientJsonWithOutcome("https://transport.example/profile", { retries: 0 }))
      .resolves.toEqual({ kind: "transport-error", data: null });
  });

  it("preserves transport-failure provenance when serving a negative-cache hit", async () => {
    const { resilientJsonWithOutcome } = await loadClient();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ENOTFOUND"));

    await expect(resilientJsonWithOutcome("https://cached-failure.example/profile", { retries: 0 }))
      .resolves.toMatchObject({ kind: "transport-error" });
    await expect(resilientJsonWithOutcome("https://cached-failure.example/profile", { retries: 0 }))
      .resolves.toMatchObject({ kind: "transport-error" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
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

    await resilientJson("https://flaky.example/a", { retries: 0 });
    await resilientJson("https://flaky.example/b", { retries: 0 });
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

  it("allows explicit recovery probes through host cooldowns and closes them on success", async () => {
    process.env.HTTP_LATENCY_BUDGET_MS = "50";
    process.env.HTTP_LATENCY_SAMPLES = "2";
    const { resilientJson, hostBreakerSnapshot } = await loadClient();
    let dials = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      dials++;
      await new Promise((resolve) => setTimeout(resolve, 80));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await resilientJson("https://slow.example/a", { retries: 0 });
    await resilientJson("https://slow.example/b", { retries: 0 });
    expect(hostBreakerSnapshot()).toMatchObject([
      { host: "slow.example", reason: "too-slow" },
    ]);

    const beforeSkippedCall = dials;
    await expect(resilientJson("https://slow.example/c", { retries: 0 })).resolves.toBeNull();
    expect(dials).toBe(beforeSkippedCall);

    fetchSpy.mockImplementationOnce(async () => {
      dials++;
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    await expect(resilientJson("https://slow.example/d", {
      retries: 0,
      bypassHostBreaker: true,
    })).resolves.toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledTimes(beforeSkippedCall + 1);
    expect(hostBreakerSnapshot()).toEqual([]);

    fetchSpy.mockImplementation(async (input) => {
      if (String(input).includes("dead.example")) throw new Error("ENOTFOUND");
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    await resilientJson("https://dead.example/a", { retries: 0 });
    await resilientJson("https://dead.example/b", { retries: 0 });
    const beforeDeadHostProbe = fetchSpy.mock.calls.length;
    fetchSpy.mockImplementationOnce(async () => {
      return new Response(JSON.stringify({ recovered: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    await expect(resilientJson("https://dead.example/c", {
      retries: 0,
      bypassHostBreaker: true,
    })).resolves.toEqual({ recovered: true });
    expect(fetchSpy).toHaveBeenCalledTimes(beforeDeadHostProbe + 1);
    expect(hostBreakerSnapshot()).toEqual([]);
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
    const { resilientJson, isHostSkippedForLatency } = await loadClient();

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await new Promise((r) => setTimeout(r, 80));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await resilientJson("https://slow-provider.example/apis/a", { retries: 0 });
    await resilientJson("https://slow-provider.example/apis/b", { retries: 0 });

    expect(isHostSkippedForLatency("https://slow-provider.example/apis/c")).toBe(true);
    expect(isHostSkippedForLatency("https://other.example/x")).toBe(false);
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

    expect(await resilientJson("https://slow.example/a", { retries: 0 })).toBeNull();
    // One call records one failure — not zero, which is what used to happen.
    expect(hostBreakerSnapshot().length).toBe(0); // threshold is 2
    expect(await resilientJson("https://slow.example/b", { retries: 0 })).toBeNull();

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

    await resilientJson("https://expired.example/a", { retries: 0, totalTimeoutMs: 1 });
    await resilientJson("https://expired.example/b", { retries: 0, totalTimeoutMs: 1 });

    expect(hostBreakerSnapshot().length).toBeGreaterThan(0);
  });

  it("caps environment and per-call timeout overrides at 30 seconds", async () => {
    process.env.HTTP_HARD_TIMEOUT_MS = "60000";
    process.env.HTTP_TIMEOUT_MS = "60000";
    process.env.HTTP_TOTAL_TIMEOUT_MS = "60000";
    vi.useFakeTimers();
    const { resilientJson, hostBreakerSnapshot } = await loadClient();
    const requestState: { signal?: AbortSignal } = {};

    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) => new Promise((_resolve, reject) => {
        requestState.signal = (init as RequestInit | undefined)?.signal as AbortSignal;
        requestState.signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      }),
    );

    const request = resilientJson("https://capped.example/slow", {
      timeoutMs: 60_000,
      totalTimeoutMs: 60_000,
      retries: 0,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(requestState.signal).toBeDefined();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(requestState.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(request).resolves.toBeNull();
    expect(requestState.signal?.aborted).toBe(true);
    expect(hostBreakerSnapshot()).toHaveLength(0); // only one failure
  });

  it("allows 30 seconds for ESPN API hosts while enforcing that deadline", async () => {
    process.env.HTTP_HARD_TIMEOUT_MS = "9000";
    process.env.HTTP_TIMEOUT_MS = "9000";
    process.env.HTTP_TOTAL_TIMEOUT_MS = "9000";
    vi.useFakeTimers();
    const { resilientJson } = await loadClient();
    const requestState: { signal?: AbortSignal } = {};

    vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) => new Promise((_resolve, reject) => {
        requestState.signal = (init as RequestInit | undefined)?.signal as AbortSignal;
        requestState.signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      }),
    );

    const request = resilientJson("https://sports.core.api.espn.com/v2/test", {
      timeoutMs: 30_000,
      totalTimeoutMs: 30_000,
      retries: 0,
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(requestState.signal).toBeDefined();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(requestState.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(request).resolves.toBeNull();
    expect(requestState.signal?.aborted).toBe(true);
  });

  it("does not demote a slow-but-successful ESPN host under a shorter generic latency budget", async () => {
    process.env.HTTP_LATENCY_BUDGET_MS = "50";
    process.env.HTTP_LATENCY_SAMPLES = "2";
    const { resilientJson, hostBreakerSnapshot, isHostSkippedForLatency } = await loadClient();

    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 80));
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });

    await resilientJson("https://sports.core.api.espn.com/v2/a", { retries: 0 });
    await resilientJson("https://sports.core.api.espn.com/v2/b", { retries: 0 });

    expect(isHostSkippedForLatency("https://sports.core.api.espn.com/v2/c")).toBe(false);
    expect(hostBreakerSnapshot()).toEqual([]);
  });

  it("cancels a signal-bound request without poisoning caches or the host breaker", async () => {
    const { resilientJson, hostBreakerSnapshot } = await loadClient();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementationOnce(
      (_input, init) => new Promise((_resolve, reject) => {
        const signal = (init as RequestInit | undefined)?.signal;
        signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      }),
    ).mockResolvedValueOnce(new Response(JSON.stringify({ fresh: true }), { status: 200 }));
    const controller = new AbortController();
    const request = resilientJson("https://cancel.example/profile", {
      signal: controller.signal,
      retries: 0,
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(request).resolves.toBeNull();
    expect(hostBreakerSnapshot()).toHaveLength(0);

    await expect(resilientJson("https://cancel.example/profile", { retries: 0 }))
      .resolves.toEqual({ fresh: true });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("coalesces signal-bound requests only within the same cancellation scope", async () => {
    const { resilientJson, hostBreakerSnapshot } = await loadClient();
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(
      (_input, init) => new Promise((_resolve, reject) => {
        const signal = (init as RequestInit | undefined)?.signal;
        signal?.addEventListener("abort", () =>
          reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
        );
      }),
    );
    const controller = new AbortController();
    const options = { signal: controller.signal, retries: 0 };
    const first = resilientJson("https://scoped.example/profile", options);
    const second = resilientJson("https://scoped.example/profile", options);

    await Promise.resolve();
    await Promise.resolve();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    controller.abort();
    await expect(Promise.all([first, second])).resolves.toEqual([null, null]);
    expect(hostBreakerSnapshot()).toHaveLength(0);
  });

  it("forceRefresh bypasses response caches and replaces the cached result", async () => {
    const { resilientJson } = await loadClient();
    let revision = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      revision++;
      return new Response(JSON.stringify({ revision }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    const url = "https://cache.example/stats";

    expect(await resilientJson<{ revision: number }>(url, { retries: 0, cacheTtlMs: 60_000 }))
      .toEqual({ revision: 1 });
    expect(await resilientJson<{ revision: number }>(url, { retries: 0, cacheTtlMs: 60_000 }))
      .toEqual({ revision: 1 });
    expect(fetchSpy).toHaveBeenCalledTimes(1);

    expect(await resilientJson<{ revision: number }>(url, {
      retries: 0,
      cacheTtlMs: 60_000,
      forceRefresh: true,
    })).toEqual({ revision: 2 });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    const refreshRequest = fetchSpy.mock.calls[1][1] as (RequestInit & { next?: unknown }) | undefined;
    expect(refreshRequest?.cache).toBe("no-store");
    expect(refreshRequest?.next).toBeUndefined();

    // The fresh response replaces the previous cached value for later reads.
    expect(await resilientJson<{ revision: number }>(url, { retries: 0, cacheTtlMs: 60_000 }))
      .toEqual({ revision: 2 });
    expect(fetchSpy).toHaveBeenCalledTimes(2);
  });

  it("resetHostBreakers clears state for tests and diagnostics", async () => {
    const { resilientJson, hostBreakerSnapshot, resetHostBreakers } = await loadClient();
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ENOTFOUND"));

    await resilientJson("https://dead.example/a", { retries: 0 });
    await resilientJson("https://dead.example/b", { retries: 0 });
    expect(hostBreakerSnapshot().length).toBeGreaterThan(0);

    resetHostBreakers();
    expect(hostBreakerSnapshot()).toHaveLength(0);
  });
});
