import { db } from "@/db";
import { savedSlips, dailyPicks } from "@/db/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import { requireCronAuth } from "@/lib/apiAuth";
import type { FixtureLite } from "@/lib/espn";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";
import { settleAccumulator } from "@/db/queries/settlement";
import { settleAccumulatorOutcomes, storedAccumulatorLegOdds } from "@/lib/settlement/accumulator";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const ESPN = "https://site.api.espn.com/apis/site/v2/sports/soccer";

// ─── ESPN response shape for boxscore ───────────────────────────────────────
interface EspnStatEntry { name: string; displayValue: string }
interface EspnTeamStats { statistics?: EspnStatEntry[] }
interface EspnBoxscoreResponse {
  header?: {
    competitions?: Array<{
      status?: { type?: { state?: string } };
      competitors?: Array<{ homeAway?: string; score?: string | number }>;
    }>;
  };
  boxscore?: { teams?: EspnTeamStats[] };
}

function parseBoxTeams(teams: EspnTeamStats[]): Record<string, number> {
  const parse = (stats: EspnStatEntry[]) => {
    const m: Record<string, number> = {};
    for (const s of stats) {
      const value = Number.parseFloat(s.displayValue);
      if (Number.isFinite(value) && value >= 0) m[s.name] = value;
    }
    return m;
  };
  const h = parse(teams[0]?.statistics ?? []);
  const a = parse(teams[1]?.statistics ?? []);
  const fields: Array<[string, number | undefined]> = [
    ["homeShots", h.totalShots], ["awayShots", a.totalShots],
    ["homeSot", h.shotsOnTarget], ["awaySot", a.shotsOnTarget],
    ["homeCorners", h.wonCorners], ["awayCorners", a.wonCorners],
    ["homeCards", h.yellowCards], ["awayCards", a.yellowCards],
    ["homeOffsides", h.offsides], ["awayOffsides", a.offsides],
    ["homeSaves", h.saves], ["awaySaves", a.saves],
    ["homeInterceptions", h.interceptions], ["awayInterceptions", a.interceptions],
    ["homeFouls", h.foulsCommitted], ["awayFouls", a.foulsCommitted],
    ["homeRedCards", h.redCards], ["awayRedCards", a.redCards],
  ];
  const boxscore: Record<string, number> = {};
  for (const [key, value] of fields) {
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) boxscore[key] = value;
  }
  return boxscore;
}

interface MatchResult {
  finished: boolean;
  homeScore: number | null;
  awayScore: number | null;
  box: Record<string, number> | null;
}

/**
 * Fetch a specific match's final result + boxscore by slug + eventId.
 * Works for ANY finished match on any date — not limited to today's scoreboard.
 */
async function fetchMatchById(slug: string, eventId: string): Promise<MatchResult | null> {
  try {
    const res = await fetch(`${ESPN}/${slug}/summary?event=${eventId}`, {
      next: { revalidate: 600 },
    });
    if (!res.ok) return null;
    const data = await res.json() as EspnBoxscoreResponse;

    const comp = data.header?.competitions?.[0];
    const state = comp?.status?.type?.state;
    const competitors = comp?.competitors ?? [];
    const home = competitors.find((c) => c.homeAway === "home");
    const away = competitors.find((c) => c.homeAway === "away");

    if (state !== "post") {
      return { finished: false, homeScore: null, awayScore: null, box: null };
    }

    const teams = data.boxscore?.teams;
    const box = teams && teams.length >= 2 ? parseBoxTeams(teams) : null;

    return {
      finished: true,
      homeScore: parseNonNegativeIntegerScore(home?.score),
      awayScore: parseNonNegativeIntegerScore(away?.score),
      box,
    };
  } catch {
    return null;
  }
}

/**
 * Scheduled settlement job:
 *  1) Settle pending accumulator slips whose ALL legs have finished.
 *  2) Settle pending dailyPicks against their own finished matches.
 * Ranking-mode snapshots are captured before kickoff and settled by
 * /api/cron/settle; this post-match-only route must not create new rankings.
 *
 * Trigger via GET/POST from an external cron (e.g. every 30–60 min).
 * Protect with the CRON_SECRET env var (bearer header). A production deploy
 * with no CRON_SECRET refuses every request; dev/test stays open.
 */
async function runVerification() {
  // Retained for response compatibility. This post-match-only route must not
  // manufacture ranking forecasts after observing the result.
  const matchesLogged = 0;
  let slipsSettled = 0;
  let dailyPicksSettled = 0;

  // A/B/C/D rows are captured before kickoff and refreshed by
  // /api/cron/settle from their stored pick details.

  // ── Task 2: settle pending accumulator slips ────────────────────────────────
  const matchCache = new Map<string, MatchResult | null>();
  const getMatch = async (slug: string, id: string) => {
    const key = `${slug}|${id}`;
    if (!matchCache.has(key)) matchCache.set(key, await fetchMatchById(slug, id));
    return matchCache.get(key) ?? null;
  };

  try {
    const pendingSlips = await db
      .select()
      .from(savedSlips)
      .where(eq(savedSlips.status, "pending"))
      .limit(40);

    for (const slip of pendingSlips) {
      type PickShape = {
        fixtureId?: string;
        leagueSlug?: string;
        matchLabel?: string;
        marketName?: string;
        selection?: string;
        odds?: number | string;
        bookOdds?: number | string;
        oddsSource?: string;
        bookProvider?: string;
      };
      if (!Array.isArray(slip.picks) || slip.picks.length === 0) continue;
      const picks = slip.picks as PickShape[];
      const settledLegs: Array<{ pick: PickShape; outcome: "HIT" | "MISS" | "VOID" | "PENDING" }> = [];

      for (const pick of picks) {
        if (!pick?.fixtureId || !pick?.leagueSlug) {
          settledLegs.push({ pick, outcome: "PENDING" });
          continue;
        }
        const mr = await getMatch(pick.leagueSlug, pick.fixtureId);
        if (!mr || !mr.finished || mr.homeScore === null || mr.awayScore === null) {
          settledLegs.push({ pick, outcome: "PENDING" });
          continue;
        }

        const fx = {
          home: { name: pick.matchLabel?.split(" vs ")[0] ?? "", score: String(mr.homeScore) },
          away: { name: pick.matchLabel?.split(" vs ")[1] ?? "", score: String(mr.awayScore) },
        } as unknown as FixtureLite;

        const outcome = settlePick(
          pick.marketName ?? "",
          pick.selection  ?? "",
          fx,
          mr.box,
          mr.homeScore + mr.awayScore,
        );
        settledLegs.push({ pick, outcome });
      }

      const decision = settleAccumulatorOutcomes({
        legs: settledLegs.map(({ pick, outcome }) => ({
          outcome,
          odds: storedAccumulatorLegOdds(pick),
          oddsSource: pick.oddsSource,
          bookProvider: pick.bookProvider,
        })),
        combinedOdds: slip.combinedOdds,
        stake: slip.stake,
        trackingKey: slip.trackingKey,
      });
      if (decision.kind === "pending") continue;
      if (decision.kind === "manual_review") {
        console.warn(`[Cron] Slip #${slip.id} requires manual review (${decision.reason}); left pending.`);
        continue;
      }

      const { status, wonLegs, lostLegs, voidLegs, effectiveOdds, stake, returnAmount, pnl } = decision;
      const changed = await settleAccumulator(slip, {
        status, wonLegs, lostLegs, voidLegs, effectiveOdds, stake,
        returnAmount, pnl,
        legResults: settledLegs.map(({ pick, outcome }) => ({
          ...pick,
          odds: storedAccumulatorLegOdds(pick),
          outcome,
        })),
      });
      if (changed) slipsSettled++;
    }
  } catch {
    // slip settlement is best-effort; don't abort the whole job
  }

  // ── Task 3: settle pending daily picks ─────────────────────────────────────
  try {
    const pendingDaily = await db
      .select()
      .from(dailyPicks)
      .where(eq(dailyPicks.status, "pending"))
      .limit(50);

    for (const dp of pendingDaily) {
      if (!dp.eventId || !dp.leagueSlug) continue;

      const mr = await fetchMatchById(dp.leagueSlug, dp.eventId);
      if (!mr || !mr.finished || mr.homeScore === null || mr.awayScore === null) continue;

      const { homeScore: hScore, awayScore: aScore, box } = mr;
      const total = hScore + aScore;
      const fx = {
        home: { name: dp.match.split(" vs ")[0] ?? "", score: String(hScore) },
        away: { name: dp.match.split(" vs ")[1] ?? "", score: String(aScore) },
      } as unknown as FixtureLite;

      type DailyPickEntry = { name: string; selection: string; hitRate: number; outcome: string };
      const expectedPicks = JSON.stringify(dp.picks);
      const picks = Array.isArray(dp.picks)
        ? (dp.picks as DailyPickEntry[]).map((pick) => ({ ...pick }))
        : [];
      let hits = 0, misses = 0, pending = 0;

      for (const p of picks) {
        const o = settlePick(p.name, p.selection, fx, box, total);
        p.outcome = o;
        if (o === "HIT") hits++;
        else if (o === "MISS") misses++;
        else pending++;
      }

      const eventSnapshot = dp.eventId === null
        ? isNull(dailyPicks.eventId)
        : eq(dailyPicks.eventId, dp.eventId);
      const leagueSnapshot = dp.leagueSlug === null
        ? isNull(dailyPicks.leagueSlug)
        : eq(dailyPicks.leagueSlug, dp.leagueSlug);
      const updated = await db
        .update(dailyPicks)
        .set({
          picks,
          hits,
          misses,
          pending,
          status: pending === 0 ? "settled" : "pending",
        })
        .where(and(
          eq(dailyPicks.id, dp.id),
          eq(dailyPicks.status, "pending"),
          eq(dailyPicks.pickDate, dp.pickDate),
          eq(dailyPicks.match, dp.match),
          eq(dailyPicks.league, dp.league),
          eventSnapshot,
          leagueSnapshot,
          eq(dailyPicks.hits, dp.hits),
          eq(dailyPicks.misses, dp.misses),
          eq(dailyPicks.pending, dp.pending),
          sql`${dailyPicks.picks} = ${expectedPicks}::jsonb`,
        ))
        .returning({ id: dailyPicks.id });

      if (pending === 0 && updated[0]) dailyPicksSettled++;
    }
  } catch {
    // best-effort
  }

  return {
    matchesLogged,
    slipsSettled,
    dailyPicksSettled,
  };
}

// ─── Single-pick settlement logic ────────────────────────────────────────────
function settlePick(
  name: string,
  selection: string,
  fx: FixtureLite,
  box: Record<string, number> | null,
  total: number | null,
): "HIT" | "MISS" | "VOID" | "PENDING" {
  const hn = fx.home.name;
  const an = fx.away.name;
  const hScore = parseNonNegativeIntegerScore(fx.home.score);
  const aScore = parseNonNegativeIntegerScore(fx.away.score);

  const lineM = name.match(/O\/U\s+([\d.]+)/);
  const line = lineM ? Number(lineM[1]) : NaN;
  const isOver = selection.startsWith("Over");
  const ou = (value: number): "HIT" | "MISS" | "VOID" =>
    value === line ? "VOID" : (isOver ? value > line : value < line) ? "HIT" : "MISS";
  const totalBoxStat = (homeKey: string, awayKey: string): number | null => {
    const home = box?.[homeKey];
    const away = box?.[awayKey];
    return typeof home === "number" && Number.isFinite(home) && home >= 0 &&
      typeof away === "number" && Number.isFinite(away) && away >= 0
      ? home + away
      : null;
  };

  // Goals and outcomes need observed final scores; a finished-state flag alone
  // is not enough to turn an absent score into a 0-0 result.
  if (name.includes("Total Goals")) return total === null || isNaN(line) ? "PENDING" : ou(total);
  if (name.includes(`${hn} Goals`)) return hScore === null || isNaN(line) ? "PENDING" : ou(hScore);
  if (name.includes(`${an} Goals`)) return aScore === null || isNaN(line) ? "PENDING" : ou(aScore);

  if (name.startsWith("Match Result")) {
    if (hScore === null || aScore === null) return "PENDING";
    const r = hScore > aScore ? "Home Win" : hScore === aScore ? "Draw" : "Away Win";
    return selection === r ? "HIT" : "MISS";
  }

  if (name.includes("Both Teams")) {
    if (hScore === null || aScore === null) return "PENDING";
    const both = hScore > 0 && aScore > 0;
    return (selection === "Yes" ? both : !both) ? "HIT" : "MISS";
  }

  if (!box || isNaN(line)) return "PENDING";
  const marketTotals: Array<[string, string, string]> = [
    ["Total Corners", "homeCorners", "awayCorners"],
    ["Total Cards", "homeCards", "awayCards"],
    ["Total SOT", "homeSot", "awaySot"],
    ["Total Shots", "homeShots", "awayShots"],
    ["Total Offsides", "homeOffsides", "awayOffsides"],
    ["Total Saves", "homeSaves", "awaySaves"],
  ];
  for (const [label, homeKey, awayKey] of marketTotals) {
    if (!name.includes(label)) continue;
    const actual = totalBoxStat(homeKey, awayKey);
    return actual === null ? "PENDING" : ou(actual);
  }

  return "PENDING";
}

// ─── Route handlers ───────────────────────────────────────────────────────────
// Auth lives in @/lib/apiAuth: header-only bearer token, constant-time compare,
// and FAIL CLOSED in production when CRON_SECRET is unset (it used to be
// `if (!secret) return true`, which left every write endpoint open on a deploy
// that forgot the variable).
export async function GET(req: Request) {
  const denied = requireCronAuth(req);
  if (denied) return denied;
  try {
    const result = await runVerification();
    return Response.json({ ok: true, ...result, ranAt: new Date().toISOString() });
  } catch {
    return Response.json({ ok: false, error: "Verification job failed" }, { status: 500 });
  }
}

export async function POST(req: Request) {
  return GET(req);
}
