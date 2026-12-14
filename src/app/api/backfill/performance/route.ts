// ĞIGI GIVØ — Historical performance backfill guard.
//
// A finished fixture cannot be used to recreate a pre-match prediction: the
// current engine can see match-observation xG, final scores, and post-match
// form. This endpoint still inventories historical fixtures for operators, but
// deliberately writes no ranking/value-bet rows from them. Existing pending
// forecasts are settled by /api/cron/settle using their stored picks.
//
// Trigger manually via POST. Protected by BACKFILL_SECRET or CRON_SECRET, sent
// as `Authorization: Bearer <secret>` (header only — no query secret).
// Body (all optional): days, from/to, leagues, timeBudgetMs.

import { requireBackfillAuth } from "@/lib/apiAuth";
import { LEAGUES } from "@/lib/leagues";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";
import {
  fetchApiFootballFixtures,
  fetchEspnFixtures,
  fetchOpenLigaDbFixtures,
  fetchTheSportsDbFixtures,
  type AggregatedFixture,
  type CompetitionFixtures,
} from "../../cron/daily-picks/core";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

// ─── Date window helpers ──────────────────────────────────────────────────────

function fmtDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}
function fmtCompact(d: Date): string {
  return d.toISOString().slice(0, 10).replace(/-/g, "");
}

interface Window {
  from: Date;
  to: Date;
  days: string[];
  compactDays: string[];
}

function resolveWindow(body: { from?: string; to?: string; days?: number }): Window {
  const to = body.to ? new Date(`${body.to}T23:59:59Z`) : new Date();
  const days = Number.isFinite(body.days) && (body.days ?? 0) > 0 ? Math.round(body.days!) : 60;
  const from = body.from
    ? new Date(`${body.from}T00:00:00Z`)
    : new Date(to.getTime() - (days - 1) * 24 * 3600_000);

  const daysList: string[] = [];
  const compact: string[] = [];
  const cursor = new Date(from);
  while (cursor <= to) {
    daysList.push(fmtDay(cursor));
    compact.push(fmtCompact(cursor));
    cursor.setDate(cursor.getDate() + 1);
  }
  return { from, to, days: daysList, compactDays: compact };
}

// ─── Historical fixture fetching per league ───────────────────────────────────

async function fetchHistoricalForLeague(
  slug: string,
  window: Window,
): Promise<AggregatedFixture[]> {
  const chunks: AggregatedFixture[] = [];
  for (let i = 0; i < window.compactDays.length; i += 7) {
    const range = `${window.compactDays[i]}-${window.compactDays[Math.min(i + 6, window.compactDays.length - 1)]}`;
    chunks.push(...(await fetchEspnFixtures(slug, range)));
  }

  if (chunks.length === 0) {
    if (slug.startsWith("ger.")) {
      chunks.push(...(await fetchOpenLigaDbFixtures(window.from, window.to)));
    }
    if (chunks.length === 0) {
      chunks.push(...(await fetchTheSportsDbFixtures(window.days)));
    }
    if (chunks.length === 0) {
      chunks.push(...(await fetchApiFootballFixtures(window.days)));
    }
  }
  return chunks;
}

// ─── Main inventory ───────────────────────────────────────────────────────────

export interface BackfillSummary {
  ok: boolean;
  totalProcessed: number;
  /** Always zero: post-match data cannot create a valid pre-match forecast. */
  totalSucceeded: number;
  totalFailed: number;
  leaguesSwept: number;
  valueBetsLogged: number;
  evidenceRejectedMatches: number;
  retrospectivePredictionsSkipped: number;
  window: { from: string; to: string };
  failures: Array<{ leagueSlug: string; eventId: string; error: string }>;
  note: string;
  ranAt: string;
}

async function runBackfill(body: {
  from?: string; to?: string; days?: number; leagues?: string[]; timeBudgetMs?: number;
}): Promise<BackfillSummary> {
  const window = resolveWindow(body);
  const budget = Number.isFinite(body.timeBudgetMs) && (body.timeBudgetMs ?? 0) > 0
    ? body.timeBudgetMs!
    : 240_000;
  const deadline = Date.now() + budget;

  const allowlist = new Set((body.leagues ?? []).filter(Boolean));
  const slugs = LEAGUES.map((l) => l.slug).filter((s) => allowlist.size === 0 || allowlist.has(s));
  const summary: BackfillSummary = {
    ok: true,
    totalProcessed: 0,
    totalSucceeded: 0,
    totalFailed: 0,
    leaguesSwept: 0,
    valueBetsLogged: 0,
    evidenceRejectedMatches: 0,
    retrospectivePredictionsSkipped: 0,
    window: { from: fmtDay(window.from), to: fmtDay(window.to) },
    failures: [],
    note: "Completed fixtures were inventoried but not written as predictions. Capture A/B/C/D before kickoff; /api/cron/settle handles outcomes for stored forecasts.",
    ranAt: new Date().toISOString(),
  };

  console.log(
    `[Backfill] Inventory ${summary.window.from} → ${summary.window.to} ` +
    `(${slugs.length} competitions, budget ${Math.round(budget / 1000)}s); retrospective rankings disabled.`,
  );

  for (const slug of slugs) {
    if (Date.now() > deadline) break;
    try {
      const fixtures = await fetchHistoricalForLeague(slug, window);
      if (fixtures.length === 0) continue;
      summary.leaguesSwept++;

      const comp: CompetitionFixtures = {
        leagueSlug: slug,
        competitionName: fixtures[0].fixture.leagueName,
        fixtures,
      };

      for (const { fixture: fx } of comp.fixtures) {
        if (Date.now() > deadline) break;
        if (
          fx.state !== "post" ||
          parseNonNegativeIntegerScore(fx.home.score) === null ||
          parseNonNegativeIntegerScore(fx.away.score) === null
        ) continue;
        summary.totalProcessed++;
        summary.retrospectivePredictionsSkipped++;
        console.info(
          `[Backfill] Skipping ${fx.home.name} vs ${fx.away.name} (${fx.id}): ` +
          "a post-match ranking cannot be represented as a pre-match forecast.",
        );
      }
    } catch (err) {
      console.error(`[Backfill] SKIPPED league ${slug}:`, err instanceof Error ? err.message : String(err));
    }
  }

  console.log(
    `[Backfill] Done: ${summary.totalProcessed} completed fixtures inventoried, ` +
    `${summary.retrospectivePredictionsSkipped} retrospective predictions skipped; no rows written.`,
  );
  return summary;
}

// ─── Handler ──────────────────────────────────────────────────────────────────
// Auth lives in @/lib/apiAuth: bearer header only, constant-time compare, and
// FAIL CLOSED in production when neither BACKFILL_SECRET nor CRON_SECRET is set.

export async function POST(req: Request) {
  const denied = requireBackfillAuth(req);
  if (denied) return denied;
  try {
    const body = await req.json().catch(() => ({})) as {
      from?: string; to?: string; days?: number; leagues?: string[]; timeBudgetMs?: number;
    };
    return Response.json(await runBackfill(body));
  } catch (err) {
    console.error("[Backfill] failed:", err);
    return Response.json(
      { ok: false, error: err instanceof Error ? err.message : "Backfill failed" },
      { status: 500 },
    );
  }
}

export async function GET(req: Request) {
  // GET exposes a dry-run of the window only (no processing).
  const denied = requireBackfillAuth(req);
  if (denied) return denied;
  const window = resolveWindow({});
  return Response.json({
    ok: true,
    note: "Historical prediction generation is disabled for completed fixtures because point-in-time inputs cannot be reconstructed.",
    window: { from: fmtDay(window.from), to: fmtDay(window.to), days: window.days.length },
    leagues: LEAGUES.length,
  });
}
