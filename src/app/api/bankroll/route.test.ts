// Bankroll ledger tests.
//
// The ledger bug being guarded against: the browser sent "withdraw" as a
// POSITIVE amount (it only negated "bet"), so the balance went UP by the
// withdrawal — an error of twice the amount. Fixing only the client would leave
// the API exploitable, so these tests hit the route directly with hostile
// payloads and assert the sign comes from the TYPE, never from the client.
//
// Also covered: an unknown type must be rejected rather than coerced to
// "deposit" (the old `String(type ?? "deposit")` credited the account on a typo),
// and an infinite amount must not pass the guard (Number.isFinite, not isNaN).

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  currentBalance: 0 as number | null,
  inserted: [] as Array<Record<string, unknown>>,
  transactionOptions: [] as Array<string | undefined>,
  rollbacks: 0,
  failInsert: false,
}));

vi.mock("@/db", () => {
  const selectChain = (): unknown => {
    const chain: unknown = {
      from: () => chain,
      orderBy: () => chain,
      limit: () => Promise.resolve(
        mocks.currentBalance === null ? [] : [{ balance: mocks.currentBalance }],
      ),
      then: (onF: (v: unknown) => unknown, onR: (e: unknown) => unknown) =>
        Promise.resolve([]).then(onF, onR),
    };
    return chain;
  };

  const createTransactionClient = () => ({
    select: () => selectChain(),
    insert: () => ({
      values: (v: Record<string, unknown>) => Promise.resolve().then(() => {
        mocks.inserted.push(v);
        mocks.currentBalance = v.balance as number;
        if (mocks.failInsert) throw new Error("insert failed");
      }),
    }),
  });

  return {
    db: {
      ...createTransactionClient(),
      transaction: async (
        callback: (tx: ReturnType<typeof createTransactionClient>) => Promise<unknown>,
        config?: { isolationLevel?: string },
      ) => {
        const previousBalance = mocks.currentBalance;
        const previousInsertCount = mocks.inserted.length;
        mocks.transactionOptions.push(config?.isolationLevel);
        try {
          return await callback(createTransactionClient());
        } catch (error) {
          // Model Drizzle/Postgres rollback for route-level failure assertions.
          mocks.currentBalance = previousBalance;
          mocks.inserted.length = previousInsertCount;
          mocks.rollbacks++;
          throw error;
        }
      },
    },
  };
});

const { POST } = await import("./route");

function post(body: unknown): Promise<Response> {
  return POST(
    new Request("http://localhost:3000/api/bankroll", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

beforeEach(() => {
  mocks.currentBalance = 0;
  mocks.inserted.length = 0;
  mocks.transactionOptions.length = 0;
  mocks.rollbacks = 0;
  mocks.failInsert = false;
});

describe("POST /api/bankroll — sign comes from the type", () => {
  it("DEBITS a withdrawal even when the client sends a positive amount", async () => {
    mocks.currentBalance = 1000;

    // Exactly what the broken browser sent: withdraw, +200.
    const res = await post({ type: "withdraw", amount: 200, description: "Cash out" });

    expect(await res.json()).toEqual({ ok: true, balance: 800 });
    expect(mocks.inserted[0].amount).toBe(-200);
    expect(mocks.inserted[0].balance).toBe(800);
    expect(mocks.transactionOptions).toEqual(["serializable"]);
  });

  it("rolls back the withdrawal if the ledger insert fails", async () => {
    mocks.currentBalance = 1000;
    mocks.failInsert = true;

    const res = await post({ type: "withdraw", amount: 200 });

    expect(res.status).toBe(500);
    expect(await res.json()).toEqual({ error: "server error" });
    expect(mocks.currentBalance).toBe(1000);
    expect(mocks.inserted).toHaveLength(0);
    expect(mocks.rollbacks).toBe(1);
    expect(mocks.transactionOptions).toEqual(["serializable"]);
  });

  it("credits a deposit", async () => {
    mocks.currentBalance = 0;
    const res = await post({ type: "deposit", amount: 1000 });
    expect(await res.json()).toEqual({ ok: true, balance: 1000 });
    expect(mocks.inserted[0].amount).toBe(1000);
  });

  it("debits a bet", async () => {
    mocks.currentBalance = 1000;
    await post({ type: "bet", amount: 50 });
    expect(mocks.inserted[0].amount).toBe(-50);
    expect(mocks.inserted[0].balance).toBe(950);
  });

  it("credits a win", async () => {
    mocks.currentBalance = 950;
    await post({ type: "win", amount: 100 });
    expect(mocks.inserted[0].amount).toBe(100);
    expect(mocks.inserted[0].balance).toBe(1050);
  });

  it("ignores a negative magnitude from the client — abs() then type sign", async () => {
    mocks.currentBalance = 1000;
    // A hostile client sending withdraw as -200 must still DEBIT, not credit.
    const res = await post({ type: "withdraw", amount: -200 });
    expect(await res.json()).toEqual({ ok: true, balance: 800 });
    expect(mocks.inserted[0].amount).toBe(-200);
  });

  it("rejects an unknown type instead of coercing it to a deposit", async () => {
    const res = await post({ type: "withdaw", amount: 200 }); // typo
    expect(res.status).toBe(400);
    expect(mocks.inserted).toHaveLength(0);
  });

  it("rejects a missing type instead of defaulting to deposit", async () => {
    const res = await post({ amount: 200 });
    expect(res.status).toBe(400);
    expect(mocks.inserted).toHaveLength(0);
  });

  it("rejects an infinite amount (Number.isFinite, not isNaN)", async () => {
    const res = await post({ type: "deposit", amount: "Infinity" });
    expect(res.status).toBe(400);
    expect(mocks.inserted).toHaveLength(0);
  });

  it("rejects a non-numeric amount", async () => {
    const res = await post({ type: "deposit", amount: "not-a-number" });
    expect(res.status).toBe(400);
    expect(mocks.inserted).toHaveLength(0);
  });

  it("walks the full sequence to the balance a human would compute", async () => {
    // deposit 1000 -> bet 50 -> win 100 -> withdraw 200  => 1000-50+100-200 = 850
    const steps: Array<[string, number, number]> = [
      ["deposit", 1000, 1000],
      ["bet", 50, 950],
      ["win", 100, 1050],
      ["withdraw", 200, 850],
    ];
    for (const [type, amount, expected] of steps) {
      const res = await post({ type, amount });
      const body = (await res.json()) as { balance: number };
      expect(body.balance).toBe(expected);
    }
  });
});
