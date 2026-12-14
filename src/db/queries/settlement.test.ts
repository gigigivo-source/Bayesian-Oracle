import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  transaction: vi.fn(),
  txUpdate: vi.fn(),
  txInsert: vi.fn(),
  updateSet: vi.fn(),
  updateWhere: vi.fn(),
  updateReturning: vi.fn(),
  insertValues: vi.fn(),
  insertConflict: vi.fn(),
}));

vi.mock("@/db", () => ({
  db: { transaction: mocks.transaction },
}));

import { settleAccumulator, type PendingAccumulator } from "./settlement";

function pendingSlip(): PendingAccumulator {
  return {
    id: 41,
    name: "Partial void slip",
    slipType: "highhit",
    combinedOdds: 4.2,
    combinedProb: 0.5,
    stake: 20,
    picks: [{ marketName: "Market", selection: "Over", odds: 4.2 }],
    status: "pending",
  } as unknown as PendingAccumulator;
}

describe("settleAccumulator persistence", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    const updateChain = {
      set: mocks.updateSet.mockReturnThis(),
      where: mocks.updateWhere.mockReturnThis(),
      returning: mocks.updateReturning,
    };
    const insertChain = {
      values: mocks.insertValues.mockReturnThis(),
      onConflictDoNothing: mocks.insertConflict,
    };
    mocks.txUpdate.mockReturnValue(updateChain);
    mocks.txInsert.mockReturnValue(insertChain);
    mocks.transaction.mockImplementation(async (callback: (tx: unknown) => unknown) =>
      await callback({ update: mocks.txUpdate, insert: mocks.txInsert }),
    );
  });

  it("persists effective odds and the actual refund-adjusted payout", async () => {
    mocks.updateReturning.mockResolvedValueOnce([{ id: 41 }]);
    mocks.insertConflict.mockResolvedValue(undefined);

    const changed = await settleAccumulator(pendingSlip(), {
      status: "won",
      wonLegs: 1,
      lostLegs: 0,
      voidLegs: 1,
      effectiveOdds: 1.75,
      stake: 20,
      returnAmount: 35,
      pnl: 15,
      legResults: [{ outcome: "won" }, { outcome: "void" }],
    });

    expect(changed).toBe(true);
    expect(mocks.updateSet).toHaveBeenCalledWith({ status: "won", combinedOdds: 1.75 });
    expect(mocks.insertValues).toHaveBeenCalledWith(expect.objectContaining({
      slipId: 41,
      combinedOdds: 1.75,
      status: "won",
      stake: 20,
      returnAmount: 35,
      pnl: 15,
    }));
  });

  it("does not insert a second performance record when another run loses the pending-row race", async () => {
    mocks.updateReturning
      .mockResolvedValueOnce([{ id: 41 }])
      .mockResolvedValueOnce([]);
    mocks.insertConflict.mockResolvedValue(undefined);
    const value = {
      status: "void" as const,
      wonLegs: 0,
      lostLegs: 0,
      voidLegs: 2,
      effectiveOdds: 1,
      stake: 10,
      returnAmount: 10,
      pnl: 0,
      legResults: [{ outcome: "void" }, { outcome: "void" }],
    };

    expect(await settleAccumulator(pendingSlip(), value)).toBe(true);
    expect(await settleAccumulator(pendingSlip(), value)).toBe(false);
    expect(mocks.insertValues).toHaveBeenCalledTimes(1);
  });

  it("keeps the original quoted price on a losing slip", async () => {
    mocks.updateReturning.mockResolvedValueOnce([{ id: 41 }]);
    mocks.insertConflict.mockResolvedValue(undefined);

    await settleAccumulator(pendingSlip(), {
      status: "lost",
      wonLegs: 0,
      lostLegs: 1,
      voidLegs: 0,
      effectiveOdds: null,
      stake: 20,
      returnAmount: 0,
      pnl: -20,
      legResults: [{ outcome: "lost" }],
    });

    expect(mocks.updateSet).toHaveBeenCalledWith({ status: "lost" });
    expect(mocks.insertValues).toHaveBeenCalledWith(expect.objectContaining({
      combinedOdds: 4.2,
      returnAmount: 0,
      pnl: -20,
    }));
  });
});
