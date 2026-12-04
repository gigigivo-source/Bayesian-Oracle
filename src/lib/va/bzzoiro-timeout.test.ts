import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hostBreakerSnapshot, resetHostBreakers } from "@/lib/httpClient";
import { __clearXgCacheForTests, fetchEventDetail } from "./xgFetcher";

beforeEach(() => {
  process.env.BZOOIRO_KEY = "test-key";
  resetHostBreakers();
  __clearXgCacheForTests();
});

afterEach(() => {
  delete process.env.BZOOIRO_KEY;
  vi.unstubAllGlobals();
  vi.useRealTimers();
  resetHostBreakers();
});

describe("Bzzoiro request ceiling and breaker", () => {
  it("aborts a hung request after three seconds", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn((_url: string, opts: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        opts.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")));
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const request = fetchEventDetail("990001");
    await vi.advanceTimersByTimeAsync(2999);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0][1].signal as AbortSignal).aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await request).toBeNull();
    expect((fetchMock.mock.calls[0][1].signal as AbortSignal).aborted).toBe(true);
  });

  it("short-circuits the host after two transport failures", async () => {
    const fetchMock = vi.fn().mockRejectedValue(new Error("network unavailable"));
    vi.stubGlobal("fetch", fetchMock);
    expect(await fetchEventDetail("990002")).toBeNull();
    expect(await fetchEventDetail("990003")).toBeNull();
    expect(await fetchEventDetail("990004")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(hostBreakerSnapshot()).toEqual(expect.arrayContaining([
      expect.objectContaining({ host: "sports.bzzoiro.com", reason: "unreachable", failures: 2 }),
    ]));
  });
});
