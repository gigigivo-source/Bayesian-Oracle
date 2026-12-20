// Settle-on-arrival shared core (P0): scope wiring, failure isolation, and
// after() scheduling semantics.
//
//   · ensureSettled runs the SAME two passes as the cron sweep, scoped to one
//     eventId, refresh FIRST and the 48h watchdog LAST (the sweep's order);
//   · a core failure is reported to error_log and never rejects;
//   · scheduleEnsureSettled registers exactly one after() callback with
//     deduplicated keys, and swallows after() throwing outside a request
//     scope (the unit-test reality).

import { beforeEach, describe, expect, it, vi } from "vitest";

const coreMocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  voidAbandoned: vi.fn(),
}));
const monitorMocks = vi.hoisted(() => ({
  captureError: vi.fn(),
}));
const afterMock = vi.hoisted(() => vi.fn());

vi.mock("./core", () => ({
  refreshPendingPerformanceRows: coreMocks.refresh,
  voidAbandonedPendingRows: coreMocks.voidAbandoned,
}));
vi.mock("@/lib/monitoring", () => ({
  captureError: monitorMocks.captureError,
}));
vi.mock("next/server", () => ({
  after: afterMock,
}));

import { ensureSettled, scheduleEnsureSettled } from "./ensureSettled";

beforeEach(() => {
  vi.clearAllMocks();
  coreMocks.refresh.mockResolvedValue({
    resolved: 4, voided: 0, win: 2, loss: 1, push: 1, matches: 1,
  });
  coreMocks.voidAbandoned.mockResolvedValue({ voided: 1, failed: 0 });
  monitorMocks.captureError.mockResolvedValue(undefined);
});

describe("ensureSettled", () => {
  it("runs the scoped refresh first, then the scoped 48h watchdog, and returns tallies", async () => {
    const result = await ensureSettled("E-1");

    expect(coreMocks.refresh).toHaveBeenCalledWith(false, { eventId: "E-1" });
    expect(coreMocks.voidAbandoned).toHaveBeenCalledWith(expect.any(Number), { eventId: "E-1" });
    expect(coreMocks.refresh.mock.invocationCallOrder[0])
      .toBeLessThan(coreMocks.voidAbandoned.mock.invocationCallOrder[0]);
    expect(result).toEqual({ refreshed: 4, voided: 1, failed: 0 });
  });

  it("reports a core failure to error_log and never rejects", async () => {
    coreMocks.refresh.mockRejectedValueOnce(new Error("boom"));

    const result = await ensureSettled("E-2");

    expect(result).toEqual({ refreshed: 0, voided: 0, failed: 1 });
    expect(monitorMocks.captureError).toHaveBeenCalledWith(
      "settle:ensureSettled",
      expect.any(Error),
      { context: { eventId: "E-2" } },
    );
  });

  it("counts watchdog row failures in the failed tally", async () => {
    coreMocks.voidAbandoned.mockResolvedValue({ voided: 0, failed: 2 });

    const result = await ensureSettled("E-3");

    expect(result).toEqual({ refreshed: 4, voided: 0, failed: 1 });
  });

  it("treats an empty eventId as a no-op", async () => {
    const result = await ensureSettled("");

    expect(result).toEqual({ refreshed: 0, voided: 0, failed: 0 });
    expect(coreMocks.refresh).not.toHaveBeenCalled();
    expect(coreMocks.voidAbandoned).not.toHaveBeenCalled();
  });
});

describe("scheduleEnsureSettled", () => {
  it("registers one after() callback and settles every deduplicated key in order", async () => {
    scheduleEnsureSettled(["A", "B", "A"]);

    expect(afterMock).toHaveBeenCalledTimes(1);
    const callback = afterMock.mock.calls[0][0] as () => Promise<void>;
    await callback();

    expect(coreMocks.refresh).toHaveBeenCalledTimes(2);
    expect(coreMocks.refresh).toHaveBeenNthCalledWith(1, false, { eventId: "A" });
    expect(coreMocks.refresh).toHaveBeenNthCalledWith(2, false, { eventId: "B" });
  });

  it("accepts a single match key", async () => {
    scheduleEnsureSettled("M-9");

    expect(afterMock).toHaveBeenCalledTimes(1);
    const callback = afterMock.mock.calls[0][0] as () => Promise<void>;
    await callback();
    expect(coreMocks.refresh).toHaveBeenCalledWith(false, { eventId: "M-9" });
  });

  it("skips scheduling when there is nothing to settle", () => {
    scheduleEnsureSettled([]);
    scheduleEnsureSettled(["", ""]);

    expect(afterMock).not.toHaveBeenCalled();
  });

  it("swallows after() failing outside a Next request scope", () => {
    afterMock.mockImplementationOnce(() => {
      throw new Error("`after` was called outside a request scope");
    });

    expect(() => scheduleEnsureSettled("X")).not.toThrow();
    expect(afterMock).toHaveBeenCalledTimes(1);
  });
});
