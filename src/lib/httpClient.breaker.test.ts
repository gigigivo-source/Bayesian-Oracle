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

const KEY_ENV = ["HTTP_HOST_FAILURE_THRESHOLD", "HTTP_HOST_OPEN_MS", "HTTP_TIMEOUT_MS", "HTTP_TOTAL_TIMEOUT_MS"] as const;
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
