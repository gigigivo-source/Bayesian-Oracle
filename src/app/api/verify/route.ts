import { fetchSummary, fetchScoreboard, type FixtureLite } from "@/lib/espn";
import { runEngineFromReal, evaluateFinishedMatch } from "@/lib/engine";
import { TOP_FEED_SLUGS } from "@/lib/leagues";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";

export const dynamic = "force-dynamic";

const ESPN_BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer";

// ─── ESPN types ───────────────────────────────────────────────────────────────

interface EspnStatEntry { name: string; displayValue: string }
interface EspnBoxscoreResponse {
  boxscore?: { teams?: Array<{ statistics?: EspnStatEntry[] }> };
}

// ─── Boxscore fetch ───────────────────────────────────────────────────────────

async function fetchBoxscore(
  slug: string,
  eventId: string,
): Promise<Record<string, number> | null> {
  try {
    const res = await fetch(`${ESPN_BASE}/${slug}/summary?event=${eventId}`, {
      next: { revalidate: 600 },
    });
    if (!res.ok) return null;
    const data = await res.json() as EspnBoxscoreResponse;
    const teams = data.boxscore?.teams;
    if (!teams || teams.length < 2) return null;

    const parse = (stats: EspnStatEntry[]): Record<string, number> => {
      const m: Record<string, number> = {};
      for (const s of stats) {
        const value = Number.parseFloat(s.displayValue);
        if (Number.isFinite(value) && value >= 0) m[s.name] = value;
      }
      return m;
    };

    const home = parse(teams[0]?.statistics ?? []);
    const away = parse(teams[1]?.statistics ?? []);
    const fields: Array<[string, number | undefined]> = [
      ["homeShots", home.totalShots], ["awayShots", away.totalShots],
      ["homeSot", home.shotsOnTarget], ["awaySot", away.shotsOnTarget],
      ["homeCorners", home.wonCorners], ["awayCorners", away.wonCorners],
      ["homeCards", home.yellowCards], ["awayCards", away.yellowCards],
      ["homeOffsides", home.offsides], ["awayOffsides", away.offsides],
      ["homeSaves", home.saves], ["awaySaves", away.saves],
    ];
    const boxscore: Record<string, number> = {};
    for (const [key, value] of fields) {
      if (typeof value === "number" && Number.isFinite(value) && value >= 0) boxscore[key] = value;
    }
    return boxscore;
  } catch {
    return null;
  }
}

// ─── Response type ────────────────────────────────────────────────────────────

interface VerifiedMatch {
  fixture:        FixtureLite;
  hitCount:       number;
  evaluatedCount: number;
  top10: Array<{
    name:       string;
    selection:  string;
    hitRate:    number;
    outcome:    string;
    reason?:    string;
  }>;
}

// ─── Route ────────────────────────────────────────────────────────────────────

export async function GET() {
  const slugsToCheck = TOP_FEED_SLUGS.slice(0, 8);
  const boards = await Promise.all(slugsToCheck.map((s) => fetchScoreboard(s)));

  const allFinished: FixtureLite[] = boards
    .flat()
    .filter((fixture) =>
      fixture.state === "post" &&
      parseNonNegativeIntegerScore(fixture.home.score) !== null &&
      parseNonNegativeIntegerScore(fixture.away.score) !== null,
    )
    .slice(0, 12);

  const verified: VerifiedMatch[] = [];

  // Sequential to avoid flooding ESPN with parallel summary requests
  for (const fx of allFinished.slice(0, 6)) {
    try {
      const [summary, boxscore] = await Promise.all([
        fetchSummary(fx.leagueSlug, fx.id),
        fetchBoxscore(fx.leagueSlug, fx.id),
      ]);

      const prediction = runEngineFromReal(fx, summary);
      evaluateFinishedMatch(fx, prediction, boxscore);
      if (!prediction.evaluatedCount || prediction.evaluatedCount < 1) continue;

      verified.push({
        fixture:        fx,
        hitCount:       prediction.hitCount       ?? 0,
        evaluatedCount: prediction.evaluatedCount ?? 0,
        top10: prediction.top10.map((m) => ({
          name:      m.name,
          selection: m.selection,
          hitRate:   m.hitRate,
          outcome:   m.outcome ?? "PENDING",
          reason:    m.reason,
        })),
      });
    } catch {
      // Skip individual failed matches — keep processing the rest
    }
  }

  return Response.json({ verified, count: verified.length });
}
