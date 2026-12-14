import { db } from "@/db";
import { performanceLog } from "@/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { ALL_RANKING_MODES, type RankingMode } from "@/lib/engine/selector";
import { asNumber, asRecord, roundTo } from "@/lib/data/sources/shared";
import { requireAppAuth } from "@/lib/apiAuth";
import { isDoubleChanceMarket } from "@/lib/engine/unsupportedMarkets";

export const dynamic = "force-dynamic";

type TopPick = {
  name: string;
  selection: string;
  hitRate: number;
  outcome: "HIT" | "MISS" | "PENDING";
  family: string;
  reason: string | null;
  /** Model-derived fair price only; never a bookmaker payout quote. */
  fairOdds: number | null;
  factors: Record<string, number> | null;
};

type ValidPayload = {
  fixture: {
    id: string;
    leagueName: string;
    leagueSlug: string | null;
    date: string;
    homeName: string;
    awayName: string;
    homeScore: number | null;
    awayScore: number | null;
  };
  picks: TopPick[];
  rankingMode: RankingMode;
};

type ParseResult =
  | { ok: true; value: ValidPayload }
  | { ok: false; error: string };

function badRequest(error: string): Response {
  return Response.json({ error }, { status: 400 });
}

/** Accept only an explicit, known A/B/C/D mode; never relabel unknown input as B. */
function toMode(value: unknown): RankingMode | null {
  const v = typeof value === "string" ? value.trim().toUpperCase() : "";
  return (ALL_RANKING_MODES as string[]).includes(v) ? (v as RankingMode) : null;
}

function requiredString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function optionalString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function score(value: unknown): number | null {
  const parsed = asNumber(value);
  return parsed !== null && Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function sanitizeFactors(value: unknown): Record<string, number> | null {
  const record = asRecord(value);
  if (!record) return null;
  const factors: Record<string, number> = {};
  for (const [key, raw] of Object.entries(record)) {
    const parsed = asNumber(raw);
    if (parsed !== null) factors[key] = parsed;
  }
  return Object.keys(factors).length > 0 ? factors : null;
}

function parsePayload(body: unknown): ParseResult {
  const root = asRecord(body);
  if (!root) return { ok: false, error: "Invalid request body" };

  const fixtureRaw = asRecord(root.fixture);
  const resultRaw = asRecord(root.result);
  if (!fixtureRaw || !resultRaw) {
    return { ok: false, error: "Missing fixture or result" };
  }

  const homeRaw = asRecord(fixtureRaw.home);
  const awayRaw = asRecord(fixtureRaw.away);
  if (!homeRaw || !awayRaw) {
    return { ok: false, error: "Invalid fixture teams" };
  }

  const id = requiredString(fixtureRaw.id);
  const leagueName = requiredString(fixtureRaw.leagueName);
  const date = requiredString(fixtureRaw.date);
  const homeName = requiredString(homeRaw.name);
  const awayName = requiredString(awayRaw.name);
  if (!id || !leagueName || !date || !homeName || !awayName) {
    return { ok: false, error: "Invalid fixture" };
  }
  if (!/^\d{4}-\d{2}-\d{2}/.test(date)) {
    return { ok: false, error: "Invalid fixture date" };
  }

  const top10Raw = resultRaw.top10;
  if (!Array.isArray(top10Raw)) {
    return { ok: false, error: "Invalid top10" };
  }

  const picks: TopPick[] = [];
  for (const raw of top10Raw.slice(0, 10)) {
    const pick = asRecord(raw);
    if (!pick) return { ok: false, error: "Invalid top10 pick" };

    const name = requiredString(pick.name);
    const selection = requiredString(pick.selection);
    const family = requiredString(pick.family);
    const hitRate = asNumber(pick.hitRate);
    if (!name || !selection || !family || hitRate === null || hitRate < 0 || hitRate > 1) {
      return { ok: false, error: "Invalid top10 pick" };
    }
    if (isDoubleChanceMarket(name)) {
      // Do not let a compatibility payload reintroduce an unsupported market
      // that the live recommendation routes intentionally withhold.
      continue;
    }

    const fairOdds = hitRate > 0 ? roundTo(1 / hitRate, 2) : null;
    const outcomeRaw = optionalString(pick.outcome);
    const outcome: TopPick["outcome"] =
      outcomeRaw === "HIT" || outcomeRaw === "MISS" ? outcomeRaw : "PENDING";

    picks.push({
      name,
      selection,
      hitRate,
      outcome,
      family,
      reason: optionalString(pick.reason),
      fairOdds,
      factors: sanitizeFactors(pick.factors),
    });
  }

  if (picks.length === 0) return { ok: false, error: "No supported forecast picks to save" };

  const rankingMode = toMode(root.rankingMode);
  if (!rankingMode) return { ok: false, error: "Invalid or missing ranking mode; expected A, B, C, or D" };

  return {
    ok: true,
    value: {
      fixture: {
        id,
        leagueName,
        leagueSlug: optionalString(fixtureRaw.leagueSlug),
        date,
        homeName,
        awayName,
        homeScore: score(homeRaw.score),
        awayScore: score(awayRaw.score),
      },
      picks,
      rankingMode,
    },
  };
}

export async function POST(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Invalid JSON body");
  }

  const parsed = parsePayload(body);
  if (!parsed.ok) return badRequest(parsed.error);

  const { fixture, picks, rankingMode } = parsed.value;

  try {
    // Idempotency is per (eventId, rankingMode) — one row per mode.
    const existing = await db
      .select({ id: performanceLog.id })
      .from(performanceLog)
      .where(and(
        eq(performanceLog.eventId, fixture.id),
        eq(performanceLog.rankingMode, rankingMode),
        isNull(performanceLog.feature),
      ))
      .limit(1);

    if (existing.length > 0) {
      return Response.json({ success: true, id: existing[0].id, alreadyExists: true });
    }

    const top10picks = picks.map((p) => ({
      name:      p.name,
      selection: p.selection,
      hitRate:   p.hitRate,
      outcome:   p.outcome,
      family:    p.family,
      reason:    p.reason,
      // This legacy compatibility writer has no trusted quote source. Keep the
      // probability-derived price as a fair estimate, not `odds` or EV.
      odds:        null,
      bookOdds:    null,
      fairOdds:    p.fairOdds,
      oddsSource:  null,
      bookProvider: null,
      ev:          null,
      factors:     p.factors,
    }));

    const hits    = top10picks.filter((p) => p.outcome === "HIT").length;
    const misses  = top10picks.filter((p) => p.outcome === "MISS").length;
    const pending = top10picks.filter((p) => p.outcome === "PENDING").length;
    const verified = hits + misses;

    // This legacy payload has no trusted prediction-time state, so it is not
    // covered by the verified pre-match unique index or the A/B/C/D report.
    // The read above remains a best-effort duplicate check for compatibility.
    const [row] = await db
      .insert(performanceLog)
      .values({
        eventId:    fixture.id,
        matchLabel: `${fixture.homeName} vs ${fixture.awayName}`,
        homeTeam:   fixture.homeName,
        awayTeam:   fixture.awayName,
        league:     fixture.leagueName,
        leagueSlug: fixture.leagueSlug,
        competitionName: fixture.leagueName,
        matchDate:  fixture.date.slice(0, 10),
        homeScore:  fixture.homeScore,
        awayScore:  fixture.awayScore,
        actualResultStatus: "unverified",
        actualResultSource: "manual-save",
        actualResultReason: "Scores supplied through a manual compatibility save are not provider-verified.",
        totalPicks: top10picks.length,
        hits,
        misses,
        pending,
        accuracy:    verified > 0 ? hits / verified : 0,
        top10Detail: top10picks,
        rankingMode,
        // The payload has no trusted prediction-time state, so keep it out of
        // verified pre-match ranking comparisons.
        isPreMatch: false,
      })
      .onConflictDoNothing()
      .returning();

    if (!row) {
      // Another writer logged this (eventId, rankingMode) first — report the
      // row we now agree on rather than a spurious 500.
      const [existingRow] = await db
        .select({ id: performanceLog.id })
        .from(performanceLog)
        .where(and(
          eq(performanceLog.eventId, fixture.id),
          eq(performanceLog.rankingMode, rankingMode),
          eq(performanceLog.isPreMatch, false),
          isNull(performanceLog.feature),
        ))
        .limit(1);
      return Response.json({
        success: true,
        id: existingRow?.id ?? null,
        rankingMode,
        alreadyExists: true,
      });
    }

    return Response.json({ success: true, id: row.id, rankingMode });
  } catch (err) {
    console.error("Performance save error:", err);
    return Response.json({ error: "Failed to save" }, { status: 500 });
  }
}
