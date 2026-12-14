// ĞIGI GIVØ — Value Bet Tracking & Post-Match Verification
// Logs value bets and verifies them against real match outcomes.

import { db } from "@/db";
import { valueBetLog } from "@/db/schema";
import { desc } from "drizzle-orm";
import { asNumber, asRecord, roundTo } from "@/lib/data/sources/shared";
import { requireAppAuth } from "@/lib/apiAuth";
import { fetchScoreboard } from "@/lib/espn";
import { canCapturePreMatchForecast } from "@/lib/performance/provenance";
import { ALL_RANKING_MODES, type RankingMode } from "@/lib/engine/selector";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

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

// ─── GET: fetch all value bets with performance stats ─────────────────────────
export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  try {
    const bets = await db.select().from(valueBetLog).orderBy(desc(valueBetLog.createdAt)).limit(200);

    const settled  = bets.filter((b) => b.outcome === "won" || b.outcome === "lost");
    const won      = bets.filter((b) => b.outcome === "won");
    const lost     = bets.filter((b) => b.outcome === "lost");
    const pending  = bets.filter((b) => b.outcome === "pending");

    const totalStaked = settled.reduce((s, b) => s + safeNumber(b.stake, 10), 0);
    const totalReturns = won.reduce((s, b) => {
      if (b.actualReturn !== null && b.actualReturn !== undefined) {
        return s + safeNumber(b.actualReturn, 0);
      }
      return s + safeNumber(b.stake, 10) * safeNumber(b.bookOdds, 1);
    }, 0);
    const totalPnl = totalReturns - totalStaked;
    const roi = totalStaked > 0 ? (totalPnl / totalStaked) * 100 : 0;
    const winRate = settled.length > 0 ? (won.length / settled.length) * 100 : 0;
    const avgEdge = bets.length > 0
      ? bets.reduce((s, b) => s + safeNumber(b.valueEdge, 0), 0) / bets.length
      : 0;

    return Response.json({
      bets: bets.map((b) => ({
        id:             b.id,
        match:          b.match,
        league:         b.leagueSlug,
        matchDate:      b.matchDate,
        marketName:     b.marketName,
        selection:      b.selection,
        oracleProb:     safeNumber(b.oracleProb),
        bookOdds:       safeNumber(b.bookOdds, 1),
        valueEdge:      safeNumber(b.valueEdge),
        kellyStake:     safeNumber(b.kellyStake),
        stake:          safeNumber(b.stake, 10),
        potentialReturn: safeNumber(b.potentialReturn),
        outcome:        b.outcome,
        actualReturn:   b.actualReturn === null ? null : safeNumber(b.actualReturn, 0),
        pnl:            b.pnl === null ? null : safeNumber(b.pnl, 0),
        createdAt:      b.createdAt,
      })),
      stats: {
        total:       bets.length,
        won:         won.length,
        lost:        lost.length,
        pending:     pending.length,
        settled:     settled.length,
        winRate:     roundTo(winRate, 1),
        roi:         roundTo(roi, 1),
        totalStaked: roundTo(totalStaked, 2),
        totalReturns: roundTo(totalReturns, 2),
        totalPnl:    roundTo(totalPnl, 2),
        avgEdge:     roundTo(avgEdge * 100, 1),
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
  const match = requiredString(data.match);
  const matchDate = requiredString(data.matchDate);
  const marketName = requiredString(data.marketName);
  const selection = requiredString(data.selection);
  const oracleProb = asNumber(data.oracleProb);
  const bookOdds = asNumber(data.bookOdds);
  const valueEdge = asNumber(data.valueEdge);
  const kellyStake = data.kellyStake === undefined ? 0 : asNumber(data.kellyStake);
  const stake = data.stake === undefined ? 10 : asNumber(data.stake);
  const rawMode = typeof data.rankingMode === "string" ? data.rankingMode.trim().toUpperCase() : "";
  const rankingMode = (ALL_RANKING_MODES as string[]).includes(rawMode) ? rawMode as RankingMode : null;

  if (!eventId || !leagueSlug || !match || !matchDate || !marketName || !selection) {
    return badRequest("Missing required fields");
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
  if (oracleProb === null || oracleProb < 0 || oracleProb > 1) {
    return badRequest("Invalid oracleProb");
  }
  if (bookOdds === null || bookOdds <= 1) {
    return badRequest("Invalid bookOdds");
  }
  if (valueEdge === null) {
    return badRequest("Invalid valueEdge");
  }
  if (kellyStake === null || kellyStake < 0) {
    return badRequest("Invalid kellyStake");
  }
  if (stake === null || stake < 0) {
    return badRequest("Invalid stake");
  }

  const potentialReturn = roundTo(stake * bookOdds, 2);
  if (!Number.isFinite(potentialReturn)) {
    return badRequest("Invalid potentialReturn");
  }

  try {
    // This authenticated writer accepts client data, so a client-supplied
    // kickoff state would not prove prediction-time provenance. Confirm the
    // exact event against the trusted scoreboard and reject closed/missing
    // fixtures rather than logging a post-match value bet.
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

    await db.insert(valueBetLog).values({
      eventId: fixture.id,
      leagueSlug: fixture.leagueSlug,
      competitionName: fixture.leagueName,
      match: `${fixture.home.name} vs ${fixture.away.name}`,
      matchDate: fixture.date.slice(0, 10),
      marketName,
      selection,
      oracleProb,
      bookOdds,
      valueEdge,
      kellyStake,
      stake,
      potentialReturn,
      outcome: "pending",
      rankingMode,
      isPreMatch: true,
    }).onConflictDoNothing();
    return Response.json({ ok: true });
  } catch (err) {
    return serverError("Value bet POST error:", err);
  }
}
