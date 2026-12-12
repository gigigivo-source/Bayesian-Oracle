import { db } from "@/db";
import { performanceLog, savedSlips, dailyPicks } from "@/db/schema";
import { and, eq, isNull } from "drizzle-orm";
import { requireCronAuth } from "@/lib/apiAuth";
import { fetchScoreboard, fetchSummary, type FixtureLite } from "@/lib/espn";
import { runEngineFromReal, evaluateFinishedMatch } from "@/lib/engine";
import { ALL_RANKING_MODES } from "@/lib/engine/selector";
import { TOP_FEED_SLUGS } from "@/lib/leagues";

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

async function fetchBoxscore(slug: string, eventId: string): Promise<Record<string, number> | null> {
  try {
    const res = await fetch(`${ESPN}/${slug}/summary?event=${eventId}`, {
      next: { revalidate: 600 },
    });
    if (!res.ok) return null;
    const data = await res.json() as EspnBoxscoreResponse;
    const teams = data.boxscore?.teams;
    if (!teams || teams.length < 2) return null;
    return parseBoxTeams(teams);
  } catch {
    return null;
  }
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

    const parseScore = (value: string | number | undefined): number | null => {
      if (value === undefined || String(value).trim() === "") return null;
      const parsed = Number(value);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
    };
    const teams = data.boxscore?.teams;
    const box = teams && teams.length >= 2 ? parseBoxTeams(teams) : null;

    return {
      finished: true,
      homeScore: parseScore(home?.score),
      awayScore: parseScore(away?.score),
      box,
    };
  } catch {
    return null;
  }
}

/**
 * Scheduled verification job — three tasks:
 *  1) Auto-log post-match Top-10 verification for recently finished matches
 *     (idempotent: skips matches already in performanceLog).
 *  2) Settle pending accumulator slips whose ALL legs have finished.
 *  3) Settle pending dailyPicks against their own finished matches.
 *
 * Trigger via GET/POST from an external cron (e.g. every 30–60 min).
 * Protect with the CRON_SECRET env var (bearer header). A production deploy
 * with no CRON_SECRET refuses every request; dev/test stays open.
 */
async function runVerification() {
  let matchesLogged = 0;
  let slipsSettled = 0;
  let dailyPicksSettled = 0;

  // ── Task 1: post-match performance logging ──────────────────────────────────
  const slugs = TOP_FEED_SLUGS.slice(0, 8);
  const boards = await Promise.all(
    slugs.map((s) => fetchScoreboard(s).catch(() => [] as FixtureLite[]))
  );
  const finished = boards
    .flat()
    .filter((f) => f.state === "post" && f.home.score !== null)
    .slice(0, 20);

  for (const fx of finished) {
    try {
      // Idempotency is per (eventId, rankingMode) — one verification row per
      // ranking-mode match. Feature rows ('corners', 'first5') reuse eventId
      // with their own rankingMode letter, so the read must be scoped to
      // feature-less rows exactly like the unique index in src/db/schema.ts.
      const existing = await db
        .select({ rankingMode: performanceLog.rankingMode })
        .from(performanceLog)
        .where(and(
          eq(performanceLog.eventId, fx.id),
          isNull(performanceLog.feature),
        ));
      const haveModes = new Set(
        existing.map((r) => (r.rankingMode ?? "B").toUpperCase() as string),
      );
      const missingModes = ALL_RANKING_MODES.filter((m) => !haveModes.has(m));
      if (missingModes.length === 0) continue;

      const summary  = await fetchSummary(fx.leagueSlug, fx.id);
      const boxscore = await fetchBoxscore(fx.leagueSlug, fx.id);

      for (const mode of missingModes) {
        const prediction = runEngineFromReal(fx, summary, undefined, { rankingMode: mode });
        evaluateFinishedMatch(fx, prediction, boxscore);

        const hits    = prediction.hitCount ?? 0;
        const misses  = prediction.top10.filter((m) => m.outcome === "MISS").length;
        const pending = prediction.top10.filter((m) => m.outcome === "PENDING" || !m.outcome).length;
        const evalC   = prediction.evaluatedCount ?? 0;

        // The select above is a TOCTOU check: /api/cron, /api/cron/settle and
        // /api/performance/save all write this table. The partial unique index
        // `performance_log_event_mode_idx` (event_id, ranking_mode) WHERE
        // feature IS NULL is the real guard — a concurrent writer that wins the
        // race makes this insert a no-op instead of a duplicate row that would
        // double-count the match in every accuracy dashboard.
        const inserted = await db.insert(performanceLog).values({
          eventId:    fx.id,
          matchLabel: `${fx.home.name} vs ${fx.away.name}`,
          homeTeam:   fx.home.name,
          awayTeam:   fx.away.name,
          league:     fx.leagueName,
          leagueSlug: fx.leagueSlug,
          competitionName: fx.leagueName,
          matchDate:  fx.date.slice(0, 10),
          homeScore:  Number(fx.home.score) || 0,
          awayScore:  Number(fx.away.score) || 0,
          totalPicks: prediction.top10.length,
          hits,
          misses,
          pending,
          accuracy: evalC > 0 ? hits / evalC : 0,
          top10Detail: prediction.top10.map((m) => {
            const odds = m.marketOdds ?? m.fairOdds ?? null;
            return {
              name:      m.name,
              selection: m.selection,
              hitRate:   m.hitRate,
              outcome:   m.outcome,
              family:    m.family,
              reason:    m.reason,
              odds,
              ev:        odds !== null ? Math.round((m.hitRate * odds - 1) * 1000) / 1000 : null,
              factors:   m.factors ?? null,
            };
          }),
          rankingMode: mode,
        }).onConflictDoNothing().returning({ id: performanceLog.id });
        // A no-op insert means another writer already logged this mode.
        if (inserted.length > 0) matchesLogged++;
      }
    } catch {
      // skip individual failed match — keep the job running
    }
  }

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
      };
      const picks = slip.picks as PickShape[];
      let allSettled = true;
      let allHit     = true;

      for (const pick of picks) {
        if (!pick?.fixtureId || !pick?.leagueSlug) { allSettled = false; continue; }
        const mr = await getMatch(pick.leagueSlug, pick.fixtureId);
        if (!mr || !mr.finished || mr.homeScore === null || mr.awayScore === null) {
          allSettled = false;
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
        if (outcome === "PENDING") { allSettled = false; continue; }
        if (outcome === "MISS") allHit = false;
      }

      if (allSettled) {
        await db
          .update(savedSlips)
          .set({ status: allHit ? "won" : "lost" })
          .where(eq(savedSlips.id, slip.id));
        slipsSettled++;
      }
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
      const picks = dp.picks as DailyPickEntry[];
      let hits = 0, misses = 0, pending = 0;

      for (const p of picks) {
        const o = settlePick(p.name, p.selection, fx, box, total);
        p.outcome = o;
        if (o === "HIT") hits++;
        else if (o === "MISS") misses++;
        else pending++;
      }

      await db
        .update(dailyPicks)
        .set({
          picks,
          hits,
          misses,
          pending,
          status: pending === 0 ? "settled" : "pending",
        })
        .where(eq(dailyPicks.id, dp.id));

      if (pending === 0) dailyPicksSettled++;
    }
  } catch {
    // best-effort
  }

  return {
    matchesLogged,
    slipsSettled,
    dailyPicksSettled,
    finishedScanned: finished.length,
  };
}

// ─── Single-pick settlement logic ────────────────────────────────────────────
function settlePick(
  name: string,
  selection: string,
  fx: FixtureLite,
  box: Record<string, number> | null,
  total: number | null,
): "HIT" | "MISS" | "PENDING" {
  const hn = fx.home.name;
  const an = fx.away.name;
  const parseScore = (value: string | null): number | null => {
    if (value === null || value.trim() === "") return null;
    const parsed = Number(value);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  };
  const hScore = parseScore(fx.home.score);
  const aScore = parseScore(fx.away.score);

  const lineM = name.match(/O\/U\s+([\d.]+)/);
  const line = lineM ? Number(lineM[1]) : NaN;
  const isOver = selection.startsWith("Over");
  const ou = (value: number): "HIT" | "MISS" =>
    (isOver ? value > line : value < line) ? "HIT" : "MISS";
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
