import { db } from "@/db";
import { bankroll } from "@/db/schema";
import { desc } from "drizzle-orm";
import { requireAppAuth } from "@/lib/apiAuth";

export const dynamic = "force-dynamic";
export const revalidate = 0;

export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  try {
    const rows = await db
      .select()
      .from(bankroll)
      .orderBy(desc(bankroll.createdAt))
      .limit(100);

    const balance      = rows[0]?.balance ?? 0;
    const deposits     = rows.filter((r) => r.type === "deposit").reduce((s, r) => s + r.amount, 0);
    const totalStaked  = rows.filter((r) => r.type === "bet").reduce((s, r) => s + Math.abs(r.amount), 0);
    const totalReturns = rows.filter((r) => r.type === "win").reduce((s, r) => s + r.amount, 0);
    const totalBets    = rows.filter((r) => r.type === "bet").length;
    const wonBets      = rows.filter((r) => r.type === "win").length;
    const profitLoss   = totalReturns - totalStaked;
    const roi          = totalStaked > 0 ? (profitLoss / totalStaked) * 100 : 0;

    return Response.json({
      balance,
      deposits,
      totalStaked,
      totalReturns,
      roi,
      profitLoss,
      totalBets,
      wonBets,
      entries: rows.map((r) => ({
        id:          r.id,
        type:        r.type,
        amount:      r.amount,
        balance:     r.balance,
        description: r.description,
        createdAt:   r.createdAt.toISOString(),
      })),
    });
  } catch {
    return Response.json({
      balance: 0, deposits: 0, totalStaked: 0, totalReturns: 0,
      roi: 0, profitLoss: 0, totalBets: 0, wonBets: 0, entries: [],
    });
  }
}

/**
 * Which ledger types move the balance up and which move it down.
 *
 * The client is NOT trusted to send a signed amount. The route derives the
 * sign from the entry type and applies it to the magnitude, so a malformed,
 * hand-crafted, or stale client can never record a withdrawal as a deposit.
 * (The browser previously sent `withdraw` as a POSITIVE amount, which credited
 * the account instead of debiting it — the balance was off by twice the
 * withdrawal. Fixing only the client would leave the API exploitable by
 * anything that posts to it directly.)
 *
 * There is deliberately no "void" type yet: that is a separate change. A void
 * is recorded as a "win" of the returned stake, which is why the ledger has no
 * neutral-but-counted state — see the audit for the win-rate consequence.
 */
const LEDGER_SIGN: Record<string, 1 | -1> = {
  deposit:  +1,
  win:      +1,
  withdraw: -1,
  bet:      -1,
};

/** Types a client may write. Anything else is rejected rather than coerced. */
const ALLOWED_TYPES = Object.keys(LEDGER_SIGN);

export async function POST(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  try {
    const body = await req.json() as { type?: string; amount?: number | string; description?: string };
    const { type, amount, description } = body;

    // Reject an unknown type instead of silently coercing it. The old code did
    // `String(type ?? "deposit")`, so a typo or a missing field quietly became
    // a deposit and CREDITED the account.
    if (typeof type !== "string" || !ALLOWED_TYPES.includes(type)) {
      return Response.json(
        { error: `invalid type; expected one of: ${ALLOWED_TYPES.join(", ")}` },
        { status: 400 },
      );
    }

    const num = Number(amount);
    // `isNaN` alone lets Infinity through: Number("Infinity") is not NaN, and
    // an infinite amount would make every later balance infinite.
    if (!Number.isFinite(num)) {
      return Response.json({ error: "invalid amount" }, { status: 400 });
    }

    // The sign comes from the TYPE, never from the client's sign.
    const magnitude = Math.abs(num);
    const amt = magnitude * LEDGER_SIGN[type];

    const newBalance = await db.transaction(
      async (tx) => {
        const rows = await tx
          .select()
          .from(bankroll)
          .orderBy(desc(bankroll.createdAt))
          .limit(1);

        const prevBalance = rows[0]?.balance ?? 0;
        const balanceAfterEntry = prevBalance + amt;

        await tx.insert(bankroll).values({
          type,
          amount:      amt,
          balance:     balanceAfterEntry,
          description: String(description ?? ""),
        });

        return balanceAfterEntry;
      },
      // Prevent concurrent ledger reads from committing balances based on the
      // same snapshot. PostgreSQL aborts one conflicting transaction; Drizzle
      // rolls it back and the outer catch returns a server error.
      { isolationLevel: "serializable" },
    );

    return Response.json({ ok: true, balance: newBalance });
  } catch {
    return Response.json({ error: "server error" }, { status: 500 });
  }
}
