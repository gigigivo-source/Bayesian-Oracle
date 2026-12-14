import { db } from "@/db";
import {
  accumulatorPerformance, dailyPickPerformance, dailyPicks, savedSlips,
  valueBetLog, valueBetPerformance,
} from "@/db/schema";
import { and, eq, gt, gte, isNotNull, isNull, lte, sql } from "drizzle-orm";
import type { AccumulatorSlipStatus } from "@/lib/settlement/accumulator";
import { isReportableValueBet } from "@/lib/performance/valueBetReporting";

export type PendingAccumulator = typeof savedSlips.$inferSelect;
export type PendingDailyPick = typeof dailyPicks.$inferSelect;
export type PendingValueBet = typeof valueBetLog.$inferSelect;

export interface AccumulatorSettlement {
  status: AccumulatorSlipStatus;
  wonLegs: number;
  lostLegs: number;
  voidLegs: number;
  /** Null for a loss; otherwise the effective post-void decimal price. */
  effectiveOdds: number | null;
  stake: number;
  returnAmount: number;
  pnl: number;
  legResults: unknown;
}
export interface DailyPickSettlement {
  hits: number; misses: number; voids: number; homeScore: number; awayScore: number; pickResults: unknown;
}
export interface ValueBetSettlement {
  outcome: "won" | "lost" | "void"; actualReturn: number; pnl: number;
}

/**
 * Read only value bets whose quote lineage is eligible for cash settlement.
 * SQL exclusions run before the batch limit so legacy/unsupported rows cannot
 * occupy every slot and starve later reportable bets; the shared JS validator
 * remains the final fail-closed check.
 */
export async function getPendingReportableValueBets(limit = 100): Promise<PendingValueBet[]> {
  const rows = await db.select().from(valueBetLog).where(and(
    eq(valueBetLog.outcome, "pending"),
    eq(valueBetLog.isPreMatch, true),
    isNotNull(valueBetLog.bookProvider),
    gt(valueBetLog.bookOdds, 1),
    gte(valueBetLog.oracleProb, 0),
    lte(valueBetLog.oracleProb, 1),
    sql`btrim(${valueBetLog.bookProvider}) <> ''`,
    sql`lower(btrim(${valueBetLog.bookProvider})) NOT IN (
      'unknown', 'n/a', 'na', 'none', 'espn', 'espn pickcenter', 'espn pick center',
      'consensus', 'bzzoiro', 'bzzoiro consensus', 'the odds api',
      'fair odds', 'fair market model', 'model derived'
    )`,
    sql`lower(btrim(${valueBetLog.bookProvider})) NOT LIKE 'espn%'`,
    sql`lower(btrim(${valueBetLog.bookProvider})) NOT LIKE 'bzzoiro%'`,
    sql`lower(btrim(${valueBetLog.bookProvider})) NOT LIKE 'the odds api%'`,
    sql`lower(btrim(${valueBetLog.bookProvider})) NOT LIKE '%consensus%'`,
    sql`lower(btrim(${valueBetLog.bookProvider})) NOT LIKE '%aggregate%'`,
    sql`lower(btrim(${valueBetLog.bookProvider})) NOT LIKE '%model-derived%'`,
    sql`lower(btrim(${valueBetLog.bookProvider})) NOT LIKE '%model derived%'`,
    sql`lower(btrim(${valueBetLog.bookProvider})) NOT LIKE '%fair odds%'`,
    sql`${valueBetLog.marketName} !~* 'double[[:space:]]+chance'`,
  )).limit(limit);
  return rows.filter(isReportableValueBet);
}

/** Read all queues once so result requests can be batched. */
export async function getPendingSettlementItems(limits = { accumulators: 50, dailyPicks: 100, valueBets: 100 }) {
  const [accumulators, picks, valueBets] = await Promise.all([
    db.select().from(savedSlips).where(eq(savedSlips.status, "pending")).limit(limits.accumulators),
    db.select().from(dailyPicks).where(eq(dailyPicks.status, "pending")).limit(limits.dailyPicks),
    getPendingReportableValueBets(limits.valueBets),
  ]);
  return { accumulators, dailyPicks: picks, valueBets };
}

export async function settleAccumulator(slip: PendingAccumulator, value: AccumulatorSettlement): Promise<boolean> {
  return db.transaction(async (tx) => {
    // Verification may take several provider calls. Compare every source field
    // used to decide or record the settlement, not just `status`: a pending
    // slip's stake can still be edited while the verifier is in flight.
    const stakeSnapshot = slip.stake === null
      ? isNull(savedSlips.stake)
      : eq(savedSlips.stake, slip.stake);
    const changed = await tx.update(savedSlips).set({
      status: value.status,
      // Keep the user's original price on a loss, but publish the effective
      // price for a winning partial-void ticket (1.0 for an all-void refund).
      ...(value.effectiveOdds === null ? {} : { combinedOdds: value.effectiveOdds }),
    }).where(and(
        eq(savedSlips.id, slip.id),
        eq(savedSlips.status, "pending"),
        eq(savedSlips.name, slip.name),
        eq(savedSlips.slipType, slip.slipType),
        eq(savedSlips.combinedOdds, slip.combinedOdds),
        stakeSnapshot,
        sql`${savedSlips.picks} = ${JSON.stringify(slip.picks)}::jsonb`,
      ))
      .returning({ id: savedSlips.id });
    if (!changed[0]) return false;
    await tx.insert(accumulatorPerformance).values({
      slipId: slip.id, name: slip.name, slipType: slip.slipType,
      totalLegs: Array.isArray(slip.picks) ? slip.picks.length : 0,
      wonLegs: value.wonLegs, lostLegs: value.lostLegs, voidLegs: value.voidLegs,
      combinedOdds: value.effectiveOdds ?? slip.combinedOdds,
      stake: value.stake ?? slip.stake ?? 0,
      status: value.status,
      returnAmount: value.returnAmount, pnl: value.pnl, legResults: value.legResults,
    }).onConflictDoNothing({ target: accumulatorPerformance.slipId });
    return true;
  });
}

export async function settleDailyPick(row: PendingDailyPick, value: DailyPickSettlement): Promise<boolean> {
  return db.transaction(async (tx) => {
    // The simpler cron verifier can persist a partial result while leaving the
    // row pending. Compare its complete source snapshot so this slower
    // multi-provider pass cannot overwrite that newer progress.
    const eventSnapshot = row.eventId === null
      ? isNull(dailyPicks.eventId)
      : eq(dailyPicks.eventId, row.eventId);
    const leagueSnapshot = row.leagueSlug === null
      ? isNull(dailyPicks.leagueSlug)
      : eq(dailyPicks.leagueSlug, row.leagueSlug);
    const changed = await tx.update(dailyPicks).set({
      picks: value.pickResults, hits: value.hits, misses: value.misses, pending: 0, status: "settled",
    }).where(and(
      eq(dailyPicks.id, row.id),
      eq(dailyPicks.status, "pending"),
      eq(dailyPicks.pickDate, row.pickDate),
      eq(dailyPicks.match, row.match),
      eq(dailyPicks.league, row.league),
      eventSnapshot,
      leagueSnapshot,
      eq(dailyPicks.hits, row.hits),
      eq(dailyPicks.misses, row.misses),
      eq(dailyPicks.pending, row.pending),
      sql`${dailyPicks.picks} = ${JSON.stringify(row.picks)}::jsonb`,
    ))
      .returning({ id: dailyPicks.id });
    if (!changed[0]) return false;
    const decided = value.hits + value.misses;
    await tx.insert(dailyPickPerformance).values({
      dailyPickId: row.id, pickDate: row.pickDate, eventId: row.eventId, match: row.match,
      league: row.league, totalPicks: Array.isArray(row.picks) ? row.picks.length : 0,
      hits: value.hits, misses: value.misses, voids: value.voids,
      accuracy: decided ? value.hits / decided : 0,
      homeScore: value.homeScore, awayScore: value.awayScore, pickResults: value.pickResults,
    }).onConflictDoNothing({ target: dailyPickPerformance.dailyPickId });
    return true;
  });
}

export async function settleValueBet(row: PendingValueBet, value: ValueBetSettlement): Promise<boolean> {
  return db.transaction(async (tx) => {
    const changed = await tx.update(valueBetLog).set(value)
      .where(and(
        eq(valueBetLog.id, row.id),
        eq(valueBetLog.outcome, "pending"),
        eq(valueBetLog.eventId, row.eventId),
        eq(valueBetLog.leagueSlug, row.leagueSlug),
        eq(valueBetLog.match, row.match),
        eq(valueBetLog.matchDate, row.matchDate),
        eq(valueBetLog.marketName, row.marketName),
        eq(valueBetLog.selection, row.selection),
        eq(valueBetLog.bookOdds, row.bookOdds),
        eq(valueBetLog.stake, row.stake),
      ))
      .returning({ id: valueBetLog.id });
    if (!changed[0]) return false;
    await tx.insert(valueBetPerformance).values({
      valueBetId: row.id, eventId: row.eventId, match: row.match, marketName: row.marketName,
      selection: row.selection, oracleProb: row.oracleProb, bookOdds: row.bookOdds,
      valueEdge: row.valueEdge, stake: row.stake, outcome: value.outcome,
      actualReturn: value.actualReturn, pnl: value.pnl,
    }).onConflictDoNothing({ target: valueBetPerformance.valueBetId });
    return true;
  });
}

export const getPendingItems = getPendingSettlementItems;
