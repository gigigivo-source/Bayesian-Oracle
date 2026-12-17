// ĞIGI GIVØ — Value Bet Tracking & Post-Match Verification
// Logs value bets and verifies them against real match outcomes.

import { db } from "@/db";
import { valueBetLog } from "@/db/schema";
import { desc } from "drizzle-orm";
import { asNumber, asRecord, roundTo } from "@/lib/data/sources/shared";
import { requireAppAuth } from "@/lib/apiAuth";
import { fetchScoreboard, fetchSummary, type FixtureLite, type OddsInfo } from "@/lib/espn";
import { runEngineFromRealWithProfiles } from "@/lib/engine";
import { bookmakerQuoteForMarket, type BookmakerOdds } from "@/lib/engine/value";
import { commonBookmakerName } from "@/lib/engine/accumulatorPricing";
import { bestPriceFor, fetchLeagueRealOdds } from "@/lib/va/realOddsFetcher";
import { isDoubleChanceMarket, withoutUnsupportedDoubleChance } from "@/lib/engine/unsupportedMarkets";
import {
  hasAuditedValueBetCashflow,
  isReportableValueBet,
  summarizeValueBetRows,
} from "@/lib/performance/valueBetReporting";
import { canCapturePreMatchForecast } from "@/lib/performance/provenance";
import { LEAGUE_MAP } from "@/lib/leagues";
import { ALL_RANKING_MODES, type RankingMode } from "@/lib/engine/selector";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

function badRequest(error: string): Response {
  return Response.json({ error }, { status: 400 });
}

/**
 * A 500 used to return the literal string "Failed" and nothing else.
 *
 * Diagnosis was impossible from the client: a missing DATABASE_URL, an
 * unreachable Neon host, a missing table after `db:push`, and a genuine bug all
 * produced the same {"error":"Failed"}. Classify the cause instead, and return a
 * code the UI can branch on.
 */
type DbFailureKind = "db_not_configured" | "db_unreachable" | "db_schema" | "db_timeout" | "internal";

function classifyDbFailure(err: unknown): { kind: DbFailureKind; message: string } {
  const raw = err instanceof Error ? err.message : String(err);
  const text = raw.toLowerCase();

  if (text.includes("database_url is required")) {
    return {
      kind: "db_not_configured",
      message: "No DATABASE_URL is set. Value-bet tracking needs Postgres — see docs/DATABASE_SETUP_TERMUX.md.",
    };
  }
  if (text.includes("relation") && text.includes("does not exist")) {
    return {
      kind: "db_schema",
      message: "The value_bet_log table does not exist yet. Run `npm run db:push`.",
    };
  }
  if (text.includes("timeout") || text.includes("timed out") || text.includes("etimedout")) {
    return {
      kind: "db_timeout",
      message: "The database did not answer in time. Check that Postgres/Neon is reachable from this device.",
    };
  }
  if (
    text.includes("econnrefused") ||
    text.includes("enotfound") ||
    text.includes("getaddrinfo") ||
    text.includes("connection terminated") ||
    text.includes("connect")
  ) {
    return {
      kind: "db_unreachable",
      message: "Could not reach the database. Verify DATABASE_URL and that Postgres is running.",
    };
  }
  return { kind: "internal", message: `Value-bet request failed: ${raw.slice(0, 200)}` };
}

function serverError(label: string, err: unknown): Response {
  console.error(label, err);
  const { kind, message } = classifyDbFailure(err);
  // `error` carries the machine-readable code so a client can branch on it
  // without parsing prose; `message` stays human-readable. Both are present
  // because the previous bare `{"error":"Failed"}` could not be diagnosed at
  // all — a missing DATABASE_URL, an unreachable host and a missing table all
  // looked identical.
  return Response.json(
    {
      error: kind,
      code: kind,
      message,
      ...(kind === "internal" ? { detail: err instanceof Error ? err.message : String(err) } : {}),
    },
    { status: 503, headers: { "Cache-Control": "no-store" } },
  );
}

function requiredString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function safeNumber(value: unknown, fallback = 0): number {
  return asNumber(value) ?? fallback;
}

function bookmakerOddsFromInfo(odds: OddsInfo | null | undefined): BookmakerOdds | null {
  if (!odds) return null;
  return {
    provider: odds.provider ?? "",
    homeML: odds.homeML ?? undefined,
    drawML: odds.drawML ?? undefined,
    awayML: odds.awayML ?? undefined,
    overUnder: odds.overUnder ?? undefined,
    overOdds: odds.overOdds ?? undefined,
    underOdds: odds.underOdds ?? undefined,
    doubleChance: odds.doubleChance,
    doubleChanceProvider: odds.doubleChanceProvider,
  };
}

/**
 * Resolve an executable quote from server-owned, market-specific feeds only.
 * ESPN summary prices are accepted only when the provider identifies a named
 * book; The Odds API rows retain the exact bookmaker supplied for that line.
 */
async function trustedQuoteForMarket(
  fixture: FixtureLite,
  summary: Awaited<ReturnType<typeof fetchSummary>>,
  market: { name: string; selection: string },
): Promise<{ decimalOdds: number; provider: string } | null> {
  const candidates: Array<{ decimalOdds: number; provider: string }> = [];
  for (const info of [summary?.odds, fixture.odds]) {
    const quote = bookmakerQuoteForMarket(
      market,
      bookmakerOddsFromInfo(info),
      fixture.home.name,
      fixture.away.name,
    );
    if (quote && commonBookmakerName([quote.provider]) !== null) candidates.push(quote);
  }

  try {
    const rows = await fetchLeagueRealOdds(fixture.leagueSlug, new Date(fixture.date));
    const quote = bestPriceFor(rows, fixture.home.name, fixture.away.name, market.name, market.selection, fixture.date);
    if (quote && commonBookmakerName([quote.bookmaker]) !== null) {
      candidates.push({ decimalOdds: quote.odds, provider: quote.bookmaker });
    }
  } catch {
    // Optional Odds API enrichment; absent prices stay absent, never model-derived.
  }

  return candidates.sort((a, b) => b.decimalOdds - a.decimalOdds)[0] ?? null;
}

// ─── GET: fetch all value bets with performance stats ─────────────────────────
export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  try {
    const bets = await db.select().from(valueBetLog).orderBy(desc(valueBetLog.createdAt)).limit(200);

    const reportable = bets.filter(isReportableValueBet);
    const summary = summarizeValueBetRows(bets);

    return Response.json({
      // Legacy rows without a trusted named-book source and withheld DC rows
      // are not serialized as odds, value, or cash performance.
      bets: reportable.map((b) => ({
        id:              b.id,
        match:           b.match,
        league:          b.leagueSlug,
        matchDate:       b.matchDate,
        marketName:      b.marketName,
        selection:       b.selection,
        oracleProb:      safeNumber(b.oracleProb),
        bookOdds:        safeNumber(b.bookOdds),
        bookProvider:    b.bookProvider,
        valueEdge:       roundTo(b.oracleProb - 1 / b.bookOdds, 4),
        kellyStake:      safeNumber(b.kellyStake),
        stake:           safeNumber(b.stake, 10),
        potentialReturn: safeNumber(b.potentialReturn),
        outcome:         b.outcome,
        actualReturn:    b.actualReturn === null ? null : safeNumber(b.actualReturn),
        pnl:             b.pnl === null ? null : safeNumber(b.pnl),
        cashflowAudited: hasAuditedValueBetCashflow(b),
        createdAt:       b.createdAt,
      })),
      stats: {
        ...summary,
        winRate:      roundTo(summary.winRate, 1),
        roi:          summary.roi === null ? null : roundTo(summary.roi, 1),
        totalStaked:  roundTo(summary.totalStaked, 2),
        totalReturns: roundTo(summary.totalReturns, 2),
        totalPnl:     summary.totalPnl === null ? null : roundTo(summary.totalPnl, 2),
        avgEdge:      roundTo(summary.avgEdge, 1),
      },
    });
  } catch (err) {
    return serverError("Value bet GET error:", err);
  }
}

// ─── POST: log a new value bet ────────────────────────────────────────────────
export async function POST(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Invalid JSON body");
  }

  const data = asRecord(body);
  if (!data) return badRequest("Invalid request body");

  const eventId = requiredString(data.eventId);
  const leagueSlug = requiredString(data.leagueSlug);
  const matchDate = requiredString(data.matchDate);
  const marketName = requiredString(data.marketName);
  const selection = requiredString(data.selection);
  // Legacy clients may still submit odds, provider, edge, or probability.
  // Those values are deliberately ignored and rebuilt from server-owned feeds.
  const stake = data.stake === undefined ? 10 : asNumber(data.stake);
  const rawMode = typeof data.rankingMode === "string" ? data.rankingMode.trim().toUpperCase() : "";
  const rankingMode = (ALL_RANKING_MODES as string[]).includes(rawMode) ? rawMode as RankingMode : null;

  if (!eventId || !leagueSlug || !matchDate || !marketName || !selection) {
    return badRequest("Missing required fields");
  }
  if (leagueSlug !== "all" && !Object.hasOwn(LEAGUE_MAP, leagueSlug)) {
    return badRequest("Unknown leagueSlug");
  }
  if (!rankingMode) return badRequest("Invalid or missing rankingMode; expected A, B, C, or D");
  const matchDay = matchDate.slice(0, 10);
  const parsedMatchDay = new Date(`${matchDay}T00:00:00.000Z`);
  if (
    !/^\d{4}-\d{2}-\d{2}$/.test(matchDay) ||
    !Number.isFinite(parsedMatchDay.getTime()) ||
    parsedMatchDay.toISOString().slice(0, 10) !== matchDay
  ) {
    return badRequest("Invalid matchDate");
  }
  if (stake === null || stake < 0) {
    return badRequest("Invalid stake");
  }
  if (isDoubleChanceMarket(marketName)) {
    return Response.json(
      { error: "Double Chance is currently withheld because available prices are aggregate consensus, not named-book quotes." },
      { status: 409 },
    );
  }

  try {
    // The request identifies a candidate only. Confirm the exact fixture and
    // all price/model fields from current server-side sources before writing.
    const fixtures = await fetchScoreboard(leagueSlug, matchDay.replaceAll("-", ""));
    const fixture = fixtures.find((candidate) => candidate.id === eventId);
    if (
      !fixture ||
      fixture.date.slice(0, 10) !== matchDay ||
      !canCapturePreMatchForecast(fixture.state, fixture.date)
    ) {
      return Response.json(
        { error: "Value bets can only be logged for an ESPN-confirmed fixture before kickoff." },
        { status: 409 },
      );
    }

    const summary = await fetchSummary(fixture.leagueSlug, fixture.id);
    const prediction = withoutUnsupportedDoubleChance(
      await runEngineFromRealWithProfiles(fixture, summary, null, rankingMode),
    );
    if (!prediction.deepStats?.provenance?.advancedEvidence.qualified) {
      return Response.json(
        { error: "The fixture does not have the required source-attributed prediction evidence." },
        { status: 409 },
      );
    }

    const market = prediction.markets.find((candidate) =>
      candidate.name === marketName && candidate.selection === selection && !candidate.rejected,
    );
    if (!market || !Number.isFinite(market.hitRate) || market.hitRate < 0 || market.hitRate > 1) {
      return Response.json(
        { error: "The selected market is not present in the current server-generated forecast." },
        { status: 409 },
      );
    }

    const quote = await trustedQuoteForMarket(fixture, summary, market);
    if (!quote || quote.decimalOdds <= 1 || commonBookmakerName([quote.provider]) === null) {
      return Response.json(
        { error: "No current direct quote from a named bookmaker is available for this market." },
        { status: 409 },
      );
    }

    const oracleProb = market.hitRate;
    const valueEdge = oracleProb - 1 / quote.decimalOdds;
    if (!(valueEdge > 0)) {
      return Response.json(
        { error: "The current named-book quote does not have positive model value." },
        { status: 409 },
      );
    }
    const payout = quote.decimalOdds - 1;
    const kellyStake = Math.max(0, Math.min((payout * oracleProb - (1 - oracleProb)) / payout, 0.25));
    const potentialReturn = roundTo(stake * quote.decimalOdds, 2);
    if (!Number.isFinite(potentialReturn)) return badRequest("Invalid potential return");

    await db.insert(valueBetLog).values({
      eventId: fixture.id,
      leagueSlug: fixture.leagueSlug,
      competitionName: fixture.leagueName,
      match: `${fixture.home.name} vs ${fixture.away.name}`,
      matchDate: fixture.date.slice(0, 10),
      marketName: market.name,
      selection: market.selection,
      oracleProb,
      bookOdds: quote.decimalOdds,
      bookProvider: quote.provider,
      valueEdge: roundTo(valueEdge, 4),
      kellyStake,
      stake,
      potentialReturn,
      outcome: "pending",
      actualReturn: null,
      pnl: null,
      rankingMode,
      isPreMatch: true,
    }).onConflictDoNothing();
    return Response.json({
      ok: true,
      bookProvider: quote.provider,
      bookOdds: quote.decimalOdds,
      oracleProb,
      valueEdge: roundTo(valueEdge, 4),
    });
  } catch (err) {
    return serverError("Value bet POST error:", err);
  }
}
