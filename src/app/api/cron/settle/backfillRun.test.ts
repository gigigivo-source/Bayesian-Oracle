// ĞIGI GIVØ — runHistoricalBackfill orchestration contract.
//
// The one-time sweep must call the five cron-identical passes in the sweep
// order with force = true, and the reopen pass must be the only one carrying
// { reopenVoid: true }.

import { describe, expect, it, vi } from "vitest";

const spies = vi.hoisted(() => ({
  normalize: vi.fn(),
  refresh: vi.fn(),
  backfillStale: vi.fn(),
  watchdog: vi.fn(),
}));

vi.mock("./core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./core")>();
  return {
    ...actual,
    normalizeBinaryOutcomes: spies.normalize,
    refreshPendingPerformanceRows: spies.refresh,
    backfillStalePerformanceOutcomes: spies.backfillStale,
    voidAbandonedPendingRows: spies.watchdog,
  };
});

const { runHistoricalBackfill } = await import("./backfill");

describe("runHistoricalBackfill", () => {
  it("runs the five passes in sweep order, forced, with reopen only on pass 3", async () => {
    spies.normalize.mockResolvedValue({ performanceRows: 3, dailyRows: 1, valueBets: 2, failed: 0 });
    spies.refresh
      .mockResolvedValueOnce({ resolved: 5, voided: 0, win: 2, loss: 2, push: 1, matches: 4 })
      .mockResolvedValueOnce({ resolved: 0, voided: 0, win: 3, loss: 0, push: 0, matches: 7 });
    spies.backfillStale.mockResolvedValue({ stamped: 2, win: 1, loss: 1, push: 0, VOID: 0, failed: 0 });
    spies.watchdog.mockResolvedValue({ finalized: 1, failed: 0 });

    const result = await runHistoricalBackfill();

    expect(spies.normalize).toHaveBeenCalledWith(true);
    expect(spies.refresh).toHaveBeenCalledTimes(2);
    expect(spies.refresh).toHaveBeenNthCalledWith(1, true);
    expect(spies.refresh).toHaveBeenNthCalledWith(2, true, { reopenVoid: true });
    expect(spies.backfillStale).toHaveBeenCalledWith(true);
    expect(spies.watchdog).toHaveBeenCalledWith(expect.any(Number));

    // Pass order: binary normalize → pending sweep → VOID reopen → stale
    // stamps → watchdog LAST.
    const order = [
      spies.normalize.mock.invocationCallOrder[0],
      spies.refresh.mock.invocationCallOrder[0],
      spies.refresh.mock.invocationCallOrder[1],
      spies.backfillStale.mock.invocationCallOrder[0],
      spies.watchdog.mock.invocationCallOrder[0],
    ];
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(new Set(order).size).toBe(5);

    expect(result).toEqual({
      normalized: { performanceRows: 3, dailyRows: 1, valueBets: 2, failed: 0 },
      refreshed: { resolved: 5, voided: 0, win: 2, loss: 2, push: 1, matches: 4 },
      reopened: { resolved: 0, voided: 0, win: 3, loss: 0, push: 0, matches: 7 },
      stamped: { stamped: 2, win: 1, loss: 1, push: 0, VOID: 0, failed: 0 },
      watchdog: { finalized: 1, failed: 0 },
    });
  });
});
