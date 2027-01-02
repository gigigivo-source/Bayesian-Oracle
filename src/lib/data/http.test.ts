import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchWithTimeout } from "./http";
import {
  countPendingDiagnosticBackgroundWork,
  diagnosticObservations,
  runDiagnosticReadOnly,
  waitForDiagnosticBackgroundWork,
} from "../diagnosticReadOnly";

function never(): Promise<never> {
  return new Promise<never>(() => undefined);
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("fetchWithTimeout", () => {
  it("returns a hard timeout when fetch never settles and abort is ignored", async () => {
    vi.stubGlobal("fetch", vi.fn((_url: string, init?: RequestInit) => {
      // Model a Termux/V8 fetch implementation that does not honor abort.
      void init?.signal;
      return never();
    }));

    await expect(fetchWithTimeout("https://provider.invalid/fixture", { timeoutMs: 10 }))
      .resolves.toEqual({ status: "timeout", httpStatus: null });
  });

  it("records pending diagnostic work when an abort-ignoring fetch never settles", async () => {
    vi.stubGlobal("fetch", vi.fn(() => never()));

    await runDiagnosticReadOnly("live", async () => {
      await expect(fetchWithTimeout("https://provider.invalid/fixture", { timeoutMs: 10 }))
        .resolves.toEqual({ status: "timeout", httpStatus: null });
      expect(diagnosticObservations()).toContainEqual(expect.objectContaining({
        kind: "diagnostic.background",
        data: expect.objectContaining({ label: "http", status: "pending", reason: "timeout" }),
      }));
    });
  });

  it("marks a late-settling abort-ignoring fetch as settled after the timeout", async () => {
    let resolveFetch!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => {
      resolveFetch = resolve;
    })));

    await runDiagnosticReadOnly("live", async () => {
      await expect(fetchWithTimeout("https://provider.invalid/fixture", { timeoutMs: 10 }))
        .resolves.toEqual({ status: "timeout", httpStatus: null });
      expect(countPendingDiagnosticBackgroundWork()).toBe(1);

      resolveFetch(new Response('{"ok":true}', {
        status: 200,
        headers: { "content-type": "application/json" },
      }));
      await expect(waitForDiagnosticBackgroundWork(100)).resolves.toBe(true);
      expect(countPendingDiagnosticBackgroundWork()).toBe(0);
      expect(diagnosticObservations()).toContainEqual(expect.objectContaining({
        kind: "diagnostic.background",
        data: expect.objectContaining({ label: "http", status: "settled" }),
      }));
    });
  });

  it("returns a hard timeout when a successful response body never settles", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({
      ok: true,
      status: 200,
      json: never,
    }) as unknown as Response));

    await expect(fetchWithTimeout("https://provider.invalid/fixture", { timeoutMs: 10 }))
      .resolves.toEqual({ status: "timeout", httpStatus: 200 });
  });

  it("honors caller cancellation even when the underlying fetch ignores abort", async () => {
    vi.stubGlobal("fetch", vi.fn(() => never()));
    const controller = new AbortController();
    const pending = fetchWithTimeout("https://provider.invalid/fixture", {
      signal: controller.signal,
      timeoutMs: 1_000,
    });

    controller.abort();

    await expect(pending).resolves.toEqual({ status: "timeout", httpStatus: null });
  });

  it("retains the status and provider body for a non-OK response", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(
      '{"message":"This endpoint is not available on your current plan"}',
      { status: 403, headers: { "Content-Type": "application/json" } },
    )));

    await expect(fetchWithTimeout("https://provider.invalid/status", { timeoutMs: 1_000 }))
      .resolves.toEqual({
        status: "http-error",
        httpStatus: 403,
        body: '{"message":"This endpoint is not available on your current plan"}',
      });
  });
});
