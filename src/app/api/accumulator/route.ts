import { fetchScoreboard, fetchSummary, type FixtureLite } from "@/lib/espn";
import { runEngineFromRealWithProfiles } from "@/lib/engine";
import { bookmakerQuoteForMarket, findValueBets, type BookmakerOdds } from "@/lib/engine/value";
import { accumulatorPrices } from "@/lib/engine/accumulatorPricing";
import { withoutUnsupportedDoubleChance } from "@/lib/engine/unsupportedMarkets";
import { ALL_RANKING_MODES, type RankingMode } from "@/lib/engine/selector";
import { db } from "@/db";
import { savedSlips } from "@/db/schema";
import { cacheKeyFromUrl, createTtlCache } from "@/lib/ttlCache";
import { recordProviderFailure, recordProviderSuccess } from "@/lib/providerScore";
import { captureError } from "@/lib/monitoring";
import { canCapturePreMatchForecast } from "@/lib/performance/provenance";

export const dynamic = "force-dynamic";
export const maxDuration = 120;

/**
 * Response cache — 15 minutes.
 *
 * This route had NO cache: every tab switch re-ran the engine across 15 league
 * scoreboards plus up to 12 match summaries. That is the 86 seconds. An
 * accumulator slate does not change inside a quarter of an hour, so recomputing
 * it per page load bought nothing and cost a phone-user a minute and a half.
 *
 * A build that produced no picks is NOT cached — see the `cacheable` flag at the
 * end. Caching an empty slate would pin a transient fixture-feed hiccup to the
 * UI for 15 minutes.
 */
const ACCA_CACHE_TTL_MS = Number(process.env.ACCUMULATOR_CACHE_TTL_MS ?? 15 * 60_000);

/** Budget for the per-match summary phase. Past this, the engine runs without. */
const ANALYSE_BUDGET_MS = Number(process.env.ACCUMULATOR_ANALYSE_BUDGET_MS ?? 30_000);
const accaCache = createTtlCache<Record<string, unknown>>({ ttlMs: ACCA_CACHE_TTL_MS });

const ELITE_SLUGS = new Set([
  "eng.1", "esp.1", "ita.1", "fra.1", "ger.1",
  "fifa.world", "uefa.champions", "uefa.europa", "uefa.euro", "conmebol.america",
]);

const ALL_SLUGS = [
  "eng.1", "esp.1", "ita.1", "fra.1", "ger.1",
  "fifa.world", "uefa.champions", "uefa.europa",
  "conmebol.libertadores", "ned.1", "por.1", "usa.1", "bra.1", "mex.1", "arg.1",
  "bel.1", "sco.1", "tur.1", "nor.1", "swe.1",
];

const STANDARD_MARKETS = new Set([
  "Total Goals O/U 0.5", "Total Goals O/U 1.5", "Total Goals O/U 2.5", "Total Goals O/U 3.5", "Total Goals O/U 4.5",
  "Both Teams To Score", "Double Chance 1X", "Double Chance 12", "Double Chance X2",
  "Total Cards O/U 1.5", "Total Cards O/U 2.5", "Total Cards O/U 3.5",
  "Total Corners O/U 7.5", "Total Corners O/U 8.5", "Total Corners O/U 9.5", "Total Corners O/U 10.5", "Total Corners O/U 11.5",
]);

function isStandardMarket(name: string): boolean {
  if (STANDARD_MARKETS.has(name)) return true;
  if (name.includes("Goals O/U 0.5") || name.includes("Goals O/U 1.5") || name.includes("Goals O/U 2.5")) return true;
  if (name.includes("Cards O/U 0.5") || name.includes("Cards O/U 1.5")) return true;
  if (name.includes("Corners O/U 3.5") || name.includes("Corners O/U 4.5")) return true;
  if (name.startsWith("Match Result")) return true;
  if (name.includes("Clean Sheet")) return true;
  return false;
}

interface AccaPick {
  matchLabel: string; league: string; leagueSlug: string; date: string;
  homeTeam: string; awayTeam: string; homeLogo: string | null; awayLogo: string | null;
  marketName: string; selection: string; hitRate: number; fairOdds: number;
  reason: string; family: string; fixtureId: string; isElite: boolean;
  valueEdge: number; bookOdds: number | null; bookProvider: string | null;
  /** `book` is a direct market quote; `model_derived` is fairOdds only. */
  oddsSource: "book" | "model_derived";
  rankingMode: RankingMode;
}

interface Accumulator {
  name: string; picks: AccaPick[]; combinedProbability: number;
  /** Null unless every leg has a directly sourced bookmaker quote. */
  combinedOdds: number | null;
  /** Model fair-price product, for reference only; never a payout quote. */
  combinedFairOdds: number;
  legs: number; risk: "LOW" | "MEDIUM" | "HIGH";
  type: "highhit" | "value";
}

/**
 * Upcoming fixtures for the accumulator.
 *
 * Why this no longer calls fetchScoreboard itself.
 * It used to fan out over ALL_SLUGS straight to ESPN. On any host where ESPN is
 * blocked — which is exactly where this app has to work, see
 * docs/NETWORK_ALLOWLIST.md — every league returned [], `upcoming.length` was 0,
 * and the route answered "Not enough upcoming matches" while /api/fixtures
 * simultaneously served 84 upcoming fixtures from openfootball. Two endpoints,
 * two different answers, same question.
 *
 * /api/fixtures already implements the full fallback chain AND caches the
 * result for an hour. Asking it is both cheaper and the only way the two
 * screens can ever agree.
 *
 * Direct ESPN remains the fallback for the case where the feed itself fails,
 * so a healthy-ESPN deployment behaves exactly as before.
 */
async function loadUpcomingFixtures(origin: string): Promise<FixtureLite[]> {
  const fromFeed = await fetchOwnFixturesFeed(origin);
  if (fromFeed.length >= 2) return fromFeed;

  // Feed unavailable — fall back to the original per-league ESPN sweep.
  const results = await Promise.all(
    ALL_SLUGS.slice(0, 15).map((s) => fetchScoreboard(s).catch(() => [] as FixtureLite[])),
  );
  return results
    .flat()
    // Fixture-feed selection for the accumulator screen, not an oracle lock
    // capture — the 12-hour official window does not apply here.
    .filter((f) => canCapturePreMatchForecast(f.state, f.date, Date.now(), { windowMs: null }))
    .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
    .slice(0, 30);
}

/**
 * How long the accumulator will wait for the fixture feed.
 *
 * Was 120s — longer than the browser's own patience, which is why the screen
 * aborted at 90s instead of showing anything. The feed caches for an hour, so a
 * warm call is ~10ms; anything approaching this ceiling means the feed is cold
 * and slow. Waiting is pointless: the per-match summary lookups still have to
 * run afterwards, so a slow feed guarantees a timeout further down.
 */
const ACCA_FEED_TIMEOUT_MS = Number(process.env.ACCUMULATOR_FEED_TIMEOUT_MS ?? 45_000);

async function fetchOwnFixturesFeed(origin: string): Promise<FixtureLite[]> {
  const startedAt = Date.now();
  try {
    const base = process.env.ACCUMULATOR_FEED_BASE ?? origin;
    const res = await fetch(`${base}/api/fixtures?days=14&stats=0`, {
      cache: "no-store",
      signal: AbortSignal.timeout(ACCA_FEED_TIMEOUT_MS),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { upcoming?: FixtureLite[] };
    // Display-only upcoming-fixture filter (see the sweep above): no lock is
    // written here, so the official-window gate is explicitly disabled.
    const upcoming = (data.upcoming ?? []).filter((f) =>
      canCapturePreMatchForecast(f.state, f.date, Date.now(), { windowMs: null }));
    if (upcoming.length > 0) {
      recordProviderSuccess("FixtureFeed", Date.now() - startedAt);
    }
    return upcoming
      .sort((a, b) => new Date(a.date).getTime() - new Date(b.date).getTime())
      .slice(0, 30);
  } catch {
    recordProviderFailure("FixtureFeed");
    return [];
  }
}

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);

  const url = new URL(req.url);
  const cacheKey = cacheKeyFromUrl(url);
  const forceRefresh = url.searchParams.get("refresh") === "true";

  if (!forceRefresh) {
    const hit = accaCache.get(cacheKey);
    if (hit) {
      return Response.json(
        { ...hit, cache: accaCache.info(cacheKey) },
        { headers: { "X-Cache": "HIT", "Cache-Control": "no-store" } },
      );
    }
  }


  // Ranking mode: ?ranking=A|B|C|D — the engine run AND the persisted slips
  // are stamped with this mode (defaults to B, the historical default).
  const qModeRaw = searchParams.get("ranking");
  const qMode = qModeRaw?.trim().toUpperCase() ?? "";
  if (qModeRaw !== null && !(ALL_RANKING_MODES as string[]).includes(qMode)) {
    return Response.json({ error: "Unknown ranking mode; expected A, B, C, or D." }, { status: 400 });
  }
  const rankingMode: RankingMode = qModeRaw === null ? "B" : qMode as RankingMode;

  const upcoming = await loadUpcomingFixtures(new URL(req.url).origin);

  if (upcoming.length < 2) {
    return Response.json({ accumulators: [], message: "Not enough upcoming matches" });
  }

  const matchPicks: Array<{ fixture: FixtureLite; picks: AccaPick[] }> = [];
  let sourceRejectedMatches = 0;

  // Hard ceiling on the analysis phase. The engine can run on null summaries
  // (that is the fail-soft path), so spending 90s fetching summaries that will
  // not arrive is strictly worse than analysing every fixture immediately
  // without them. Once the deadline passes we stop asking for summaries and
  // run the engine straight away.
  const analyseDeadline = Date.now() + ANALYSE_BUDGET_MS;

  for (const fx of upcoming.slice(0, 12)) {
    try {
      const summary =
        Date.now() < analyseDeadline
          ? await fetchSummary(fx.leagueSlug, fx.id)
          : null;
      const prediction = withoutUnsupportedDoubleChance(
        await runEngineFromRealWithProfiles(fx, summary, null, rankingMode),
      );
      // Accumulator legs are advertised as betting picks; rank-only evidence
      // is intentionally insufficient for a leg.
      if (!prediction.deepStats?.provenance?.advancedEvidence.qualified) {
        sourceRejectedMatches++;
        continue;
      }
      const isElite = ELITE_SLUGS.has(fx.leagueSlug);

      const odds: BookmakerOdds | null = summary?.odds
        ? {
            provider: summary.odds.provider ?? "",
            homeML: summary.odds.homeML ?? undefined,
            drawML: summary.odds.drawML ?? undefined,
            awayML: summary.odds.awayML ?? undefined,
            overUnder: summary.odds.overUnder ?? undefined,
            overOdds: summary.odds.overOdds ?? undefined,
            underOdds: summary.odds.underOdds ?? undefined,
            doubleChance: summary.odds.doubleChance,
            doubleChanceProvider: summary.odds.doubleChanceProvider,
          }
        : null;

      const vb = findValueBets(prediction.markets, odds, fx.home.name, fx.away.name);
      const valueMap = new Map(vb.map((v) => [v.market.name + v.market.selection, v]));

      const eligible = prediction.markets
        .filter((m) => !m.rejected && m.hitRate >= 0.75 && (isElite || isStandardMarket(m.name)))
        .sort((a, b) => b.hitRate - a.hitRate)
        .slice(0, 3)
        .map((m) => {
          const val = valueMap.get(m.name + m.selection);
          const quote = bookmakerQuoteForMarket(m, odds, fx.home.name, fx.away.name);
          const fairOdds = m.fairOdds ?? 1 / m.hitRate;
          return {
            matchLabel: `${fx.home.name} vs ${fx.away.name}`,
            league: fx.leagueName,
            leagueSlug: fx.leagueSlug,
            date: fx.date.slice(0, 10),
            homeTeam: fx.home.name,
            awayTeam: fx.away.name,
            homeLogo: fx.home.logo,
            awayLogo: fx.away.logo,
            marketName: m.name,
            selection: m.selection,
            hitRate: m.hitRate,
            fairOdds,
            reason: m.reason ?? "",
            family: m.family,
            fixtureId: fx.id,
            isElite,
            // A quote is independent of whether the model finds positive value.
            // Never substitute the model's point estimate for missing book data.
            valueEdge: val?.valueEdge ?? 0,
            bookOdds: quote?.decimalOdds ?? null,
            bookProvider: quote?.provider ?? null,
            oddsSource: quote ? "book" : "model_derived",
            rankingMode,
          } satisfies AccaPick;
        });

      if (eligible.length > 0) matchPicks.push({ fixture: fx, picks: eligible });
    } catch {
      /* skip fixture on error */
    }
  }

  if (matchPicks.length < 2) {
    return Response.json({
      accumulators: [],
      totalMatchesAnalysed: matchPicks.length,
      sourceRejectedMatches,
      message: sourceRejectedMatches > 0
        ? "No accumulator legs: the available matches did not meet the field-attributed advanced-stat evidence gate."
        : "Not enough eligible upcoming matches.",
    });
  }

  const accumulators: Accumulator[] = [];

  // ── HIGH HIT accumulators ─────────────────────────────────────────────────
  const hhTiers = [
    ["Safe Double",   2, 0.88],
    ["Safe Treble",   3, 0.85],
    ["Banker 4-Fold", 4, 0.82],
    ["Value 5-Fold",  5, 0.78],
    ["Mega 6-Fold",   6, 0.75],
  ] as const;

  for (const [name, legs, min] of hhTiers) {
    const a = buildAcca(name, matchPicks, legs, min, "highhit");
    if (a && a.picks.length >= 2) accumulators.push(a);
  }

  // ── VALUE accumulators — only picks with positive edge ────────────────────
  // C4: a "value" accumulator is only meaningful when the edge is measured
  // against a real market. Legs priced off the model's own confidence bound
  // (oddsSource "model_derived") are excluded here — including them is what
  // manufactured the +20% circular "value" in the audit.
  const valuePicks = matchPicks
    .map((mp) => ({
      ...mp,
      picks: mp.picks.filter((p) => p.oddsSource === "book" && p.valueEdge > 0),
    }))
    .filter((mp) => mp.picks.length > 0);

  if (valuePicks.length >= 2) {
    const valTiers = [
      ["Value Double",  2, 0.70],
      ["Value Treble",  3, 0.65],
      ["Value 4-Fold",  4, 0.60],
    ] as const;
    for (const [name, legs, min] of valTiers) {
      const a = buildAcca(name, valuePicks, legs, min, "value");
      if (a && a.picks.length >= 2) accumulators.push(a);
    }
  }

  // ── Cross-league accumulator ──────────────────────────────────────────────
  const cl = buildCrossLeague(matchPicks);
  if (cl) accumulators.push(cl);

  // ── Winning Combo — best single pick from each of several different
  //    matches, ranked by hit rate for maximum combined safety ───────────────
  const combo = buildWinningCombo(matchPicks);
  if (combo) accumulators.push(combo);

  // ── AUTO-TRACK: persist only fully bookmaker-priced slips ─────────────────
  // Model fair odds remain a useful reference for unpriced recommendations,
  // but must never enter the cash settlement ledger as a bookmaker payout.
  const today = new Date().toISOString().slice(0, 10);
  const untrackedAccumulators: string[] = [];
  const unpricedAccumulators = accumulators
    .filter((a) => a.combinedOdds === null)
    .map((a) => a.name);
  for (const a of accumulators) {
    if (a.combinedOdds === null) continue;
    try {
      const stampedName = `${a.name} · ${today}`;
      const trackingKey = `accumulator:${today}:${rankingMode}:${a.type}:${a.name}:book-v1`;
      await db.insert(savedSlips).values({
        name: stampedName,
        trackingKey,
        isPreMatch: true,
        slipType: a.type,
        // `odds` is the price the settlement engine consumes; set it only to
        // the same directly sourced bookmaker quote exposed as `bookOdds`.
        picks: a.picks.map((pick) => ({ ...pick, odds: pick.bookOdds, oddsSource: "book" })),
        combinedOdds: a.combinedOdds,
        combinedProb: a.combinedProbability,
        stake: 10,
        status: "pending",
        rankingMode,
      }).onConflictDoNothing();
    } catch (err) {
      // Distinguish persistence failures from intentionally unpriced model
      // references; only the former are shown as failed tracking.
      untrackedAccumulators.push(a.name);
      await captureError("accumulator:autoTrack", err, {
        context: { accumulator: a.name, slipName: `${a.name} · ${today}`, today },
      });
    }
  }

  const payload = {
    accumulators,
    totalMatchesAnalysed: matchPicks.length,
    sourceRejectedMatches,
    highHitCount: accumulators.filter((a) => a.type === "highhit").length,
    valueCount: accumulators.filter((a) => a.type === "value").length,
    untrackedAccumulators,
    unpricedAccumulators,
  };

  if (untrackedAccumulators.length > 0) {
    console.error(
      `[Accumulator] ${untrackedAccumulators.length} slip(s) returned but NOT saved for ` +
        `tracking: ${untrackedAccumulators.join(", ")}. See error_log for the cause.`,
    );
  }

  // Only cache a slate that actually built something. An empty one usually
  // means the fixture feed was thin this minute, not that the board is empty.
  accaCache.setIf(cacheKey, payload, accumulators.length > 0);

  return Response.json(
    { ...payload, cache: accaCache.info(cacheKey) },
    { headers: { "X-Cache": "MISS", "Cache-Control": "no-store" } },
  );
}

// ─── Accumulator builders ─────────────────────────────────────────────────────

function buildAcca(
  name: string,
  matchPicks: Array<{ fixture: FixtureLite; picks: AccaPick[] }>,
  legs: number,
  minHitRate: number,
  type: "highhit" | "value",
): Accumulator | null {
  const candidates: AccaPick[] = [];
  const used = new Set<string>();
  const all = matchPicks
    .flatMap((mp) => mp.picks)
    .filter((p) => p.hitRate >= minHitRate)
    .sort((a, b) =>
      type === "value" ? b.valueEdge - a.valueEdge : b.hitRate - a.hitRate
    );
  for (const p of all) {
    if (candidates.length >= legs) break;
    if (used.has(p.fixtureId)) continue;
    candidates.push(p);
    used.add(p.fixtureId);
  }
  if (candidates.length < Math.min(legs, 2)) return null;
  const prob = candidates.reduce((p, c) => p * c.hitRate, 1);
  const prices = accumulatorPrices(candidates.map(({ fairOdds, bookOdds, bookProvider }) => ({ fairOdds, bookOdds, bookProvider })));
  return {
    name,
    picks: candidates,
    combinedProbability: prob,
    ...prices,
    legs: candidates.length,
    risk: prob > 0.65 ? "LOW" : prob > 0.40 ? "MEDIUM" : "HIGH",
    type,
  };
}

function buildWinningCombo(
  matchPicks: Array<{ fixture: FixtureLite; picks: AccaPick[] }>,
): Accumulator | null {
  // Take ONLY the single strongest pick from each different match, then combine
  // the safest 3–5 into one slip. One leg per fixture guarantees independence.
  const bestPerMatch: AccaPick[] = [];
  for (const mp of matchPicks) {
    const best = [...mp.picks].sort((a, b) => b.hitRate - a.hitRate)[0];
    if (best && best.hitRate >= 0.82) bestPerMatch.push(best);
  }
  bestPerMatch.sort((a, b) => b.hitRate - a.hitRate);
  const legs = bestPerMatch.slice(0, 5);
  if (legs.length < 3) return null;

  const prob = legs.reduce((p, c) => p * c.hitRate, 1);
  const prices = accumulatorPrices(legs.map(({ fairOdds, bookOdds, bookProvider }) => ({ fairOdds, bookOdds, bookProvider })));
  return {
    name: `Winning Combo (${legs.length} Matches)`,
    picks: legs,
    combinedProbability: prob,
    ...prices,
    legs: legs.length,
    risk: prob > 0.55 ? "LOW" : prob > 0.35 ? "MEDIUM" : "HIGH",
    type: "highhit",
  };
}

function buildCrossLeague(
  matchPicks: Array<{ fixture: FixtureLite; picks: AccaPick[] }>,
): Accumulator | null {
  const byLeague = new Map<string, AccaPick>();
  for (const p of matchPicks
    .flatMap((mp) => mp.picks)
    .filter((p) => p.hitRate >= 0.80)
    .sort((a, b) => b.hitRate - a.hitRate)) {
    if (!byLeague.has(p.leagueSlug)) byLeague.set(p.leagueSlug, p);
  }
  const c = [...byLeague.values()].slice(0, 5);
  if (c.length < 2) return null;
  const prob = c.reduce((p, pk) => p * pk.hitRate, 1);
  const prices = accumulatorPrices(c.map(({ fairOdds, bookOdds, bookProvider }) => ({ fairOdds, bookOdds, bookProvider })));
  return {
    name: `Cross-League ${c.length}-Fold`,
    picks: c,
    combinedProbability: prob,
    ...prices,
    legs: c.length,
    risk: prob > 0.55 ? "LOW" : "MEDIUM",
    type: "highhit",
  };
}
