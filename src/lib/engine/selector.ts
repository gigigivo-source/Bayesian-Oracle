// ĞIGI GIVØ — Multi-Factor Market Selector
//
// Balanced 12-factor composite ranking. Every generated market is scored
// across twelve independent signals — all computed from REAL data supplied by
// the multi-source stats aggregator and the enrichment pipeline (never
// simulated values) — and ranked by the weighted composite. The composite is
// monotonic: a market with a higher composite is expected to have a higher
// true outcome probability, so Top-1 is — by construction — the single most
// reliable pick.
//
// FACTOR WEIGHTS (balanced profile, Σ = 100%):
//
//   1. Deep statistical analysis ............. 9%   ← stats aggregator xG / shot quality
//      Advanced-metric evidence (xG, xG-per-shot, SOT, shots) supporting the
//      selected side of the market.
//
//   2. All data mesh ......................... 9%   ← multi-source mesh coverage
//      How many independent real sources contributed (provider count), how
//      much of the enrichment contract they filled, and league-anchor depth.
//
//   3. Stats ................................. 9%   ← stats aggregator + calibration
//      The market's backing stat evidence. The historical hit rate /
//      calibration is only ONE PART of this factor — it never dominates the
//      composite on its own.
//
//   4. Tactical analysis ..................... 8%   ← H2H, formations, venue
//      Head-to-head scoring/result history and formation-mismatch multipliers.
//
//   5. Match importance ...................... 8%   ← derby, title race, relegation
//      Stakes-driven predictability (knockouts/derbies > dead rubbers).
//
//   6. Player vs player forms ................ 8%   ← injuries + formation duels
//      Key-player availability (injury feed) and individual matchup edges
//      (attacking vs defensive formation duels).
//
//   7. Deep statistical vector ............... 8%   ← per-team expected profiles
//      Directional support of the per-team deep profile (λ vector) for the
//      selected side/line.
//
//   8. Zero bias ............................. 8%   ← neutralise home/away favouritism
//      Penalises team-specific markets leaning on venue asymmetry; totals and
//      neutral-venue fixtures score fully.
//
//   9. Form .................................. 8%   ← team form (aggregator/ESPN)
//      Recent results momentum mapped directionally onto the market.
//
//  10. Conditional λ values .................. 8%   ← λ conditioned on real stats
//      Margin of the real-stat-conditioned λ against the line; excluded when
//      the market's backing stat is missing from the aggregator.
//
//  11. Poisson ............................... 8%   ← Poisson tail probability
//      P(selection wins) under the Poisson model for the expected event rate.
//
//  12. Statistics all states filled .......... 9%   ← canonical stats completeness
//      Share of all canonical stat fields actually filled by the aggregator
//      for both teams.
//
// DATA-GAP CONTRACT (v2 — dynamic weight redistribution, no neutral stand-ins)
//   Every factor is scored from whatever REAL data is available. When a
//   factor's data source is missing (null / unavailable) the factor is
//   EXCLUDED from the composite entirely and its weight is redistributed
//   proportionally across the remaining factors so the weights still sum to
//   exactly 100%. No simulated, default or neutral stand-in values are ever
//   substituted for missing data — a missing signal simply cannot vote.
//
//   Example: form (10%) and injuries (10%) unavailable → 20% redistributed,
//   so calibration 30%→33.3%, λ 20%→22.2%, etc. Calibration is always
//   available (it is derived from the model + empirical backtest), so the
//   denominator can never collapse to zero.
//
// STABILITY
//   The final sort is deterministic (composite desc → loss-probability asc →
//   σ-cushion desc → market id), so the same fixture + data always yields the
//   same order, and a genuinely better market always ranks above a weaker one.
//
// CONFIDENCE GATE (match-level, applied AFTER ranking — see Step 8)
//   Ranking picks the best markets FOR a match; the gate decides whether the
//   match itself is worth betting. A 0..1 confidence score blends:
//     · 50% mean calibration / historical hit rate of the returned picks
//     · 30% factor coverage (share of ranking weight backed by real data)
//     · 20% source priority (ESPN/SportScore = high, official league APIs =
//           medium, free aggregators = low) discounted by backfill-tier usage
//   plus a depth discount when fewer than 10 qualified verifiable picks exist.
//   Below the threshold (default 75%) the match is marked low confidence and,
//   depending on the caller's policy, either flagged (full Top-10 + a
//   `confidence` block for the UI warning), trimmed to the Top-3, or skipped.
//   Every match logs one `[selector][confidence]` line for monitoring.
//
// TOP-10 ORDERING (modes A–D, see `top10ByHitRate`)
//   The section labelled "TOP 10 HIGHEST HIT RATE MARKETS" is ordered by
//   nothing but hit rate (model probability) descending: #1 is the pool's
//   highest-probability market, every slot below strictly lower. No
//   calibration floor, no tier padding, no composite/value keys, no
//   post-ranking reordering of the served list.
//
// UNDER 4.5 PROBABILITY CALIBRATION (Part 2, inside scoreMarket)
//   Under 4.5 (Total or Team) markets with a raw hit rate above 0.93 are
//   ranked with adjusted = raw − (raw − 0.93) × 0.4 (e.g. 0.99 → 0.966) in the
//   calibration factor and the loss-probability tiebreak, so the engine stops
//   overvaluing their extreme probabilities.

import {
  poissonPmf,
  poissonOver,
  poissonUnder,
  negBinomOver,
  negBinomUnder,
  betaBinomOver,
  betaBinomUnder,
  clamp,
  round,
} from "./stats";
import { marketReliability, calibrateAgainstBacktest, type MatchVolatility } from "./calibration";
import { applySotTotalLineRules, applyTeamSotLineRules } from "./markets";
import type { Market, RankEVaultStatus, SafestLock, LambdaUncertaintyBand, UnanimousTop1Gate } from "./types";
import type { LambdaSet } from "./lambdas";
import { isProvisionalPick } from "./degradation";
export { isProvisionalPick } from "./degradation";
import { LEAGUE_ANCHORS, getAnchors } from "./statisticalAnchors";
import { analyseFormationMismatch } from "./players";
import type { OddsInfo } from "../espn";
import {
  currentDiagnosticLabel,
  recordDiagnosticObservation,
  withDiagnosticLabel,
} from "../diagnosticReadOnly";
import {
  STAT_FIELDS,
  nonNullFieldCount,
  type CanonicalMatchStats,
  type StatKey,
} from "../data/types";


// ─── Ranking mode (A = Classic, B = 12-factor, C = Hybrid, D = Consensus, E = Vault) ─
export type RankingMode = 'A' | 'B' | 'C' | 'D' | 'E';

/** The four base scoring modes. Rank E runs as a separate Vault shortlist over the eligible market pool. */
export const ALL_RANKING_MODES: Exclude<RankingMode, 'E'>[] = ['A', 'B', 'C', 'D'];

export function resolveRankingMode(opts?: SelectOptions): RankingMode {
  const fromOpts = opts?.rankingMode ? String(opts.rankingMode).toUpperCase() : null;
  if (fromOpts === 'A' || fromOpts === 'B' || fromOpts === 'C' || fromOpts === 'D' || fromOpts === 'E') return fromOpts as RankingMode;
  const envRaw = (typeof process !== 'undefined' && process.env && process.env.RANKING_MODE) ? String(process.env.RANKING_MODE).toUpperCase() : '';
  if (envRaw === 'A' || envRaw === 'B' || envRaw === 'C' || envRaw === 'D' || envRaw === 'E') return envRaw as RankingMode;
  return 'B';
}

export function rankingModeLogLine(mode: RankingMode): string {
  if (mode === 'A') return 'Selector Ranking mode: A Classic';
  if (mode === 'B') return 'Selector Ranking mode: B 12-Factor';
  if (mode === 'C') return '[Selector] Ranking mode: C Hybrid';
  if (mode === 'D') return 'Selector Ranking mode: D Consensus';
  return 'Selector Ranking mode: E Vault';
}

// ─── Classic 11-factor weights (Rank A) ─────────────────────────────────────
export const RANKING_WEIGHTS_CLASSIC = {
  calibration:      0.30, // Calibration / hit rate
  poisson:          0.20, // Poisson lambda
  form:             0.10, // Player / team form
  injury:           0.10, // Injury impact
  volatility:       0.10, // Market volatility
  tactical:         0.05, // Tactical matchup
  importance:       0.05, // Match importance
  leagueDepth:      0.05, // League depth
  marketConfidence: 0.05, // Market confidence / liquidity
  zeroBias:         0.05, // Zero bias
  weather:          0.05, // Weather / pitch
} as const;

export type ClassicFactorKey = keyof typeof RANKING_WEIGHTS_CLASSIC;

export const FACTOR_LABELS_CLASSIC: Record<ClassicFactorKey, string> = {
  calibration:      "Calibration",
  poisson:          "Poisson lambda",
  form:             "Player / team form",
  injury:           "Injury impact",
  volatility:       "Market volatility",
  tactical:         "Tactical matchup",
  importance:       "Match importance",
  leagueDepth:      "League depth",
  marketConfidence: "Market confidence",
  zeroBias:         "Zero bias",
  weather:          "Weather / pitch",
};

const ALL_CLASSIC_KEYS: ClassicFactorKey[] = Object.keys(RANKING_WEIGHTS_CLASSIC) as ClassicFactorKey[];

const TOTAL_CLASSIC_WEIGHT = ALL_CLASSIC_KEYS.reduce((s, k) => s + RANKING_WEIGHTS_CLASSIC[k], 0);


// ─── Factor weights (balanced 12-factor profile, Σ = 100%) ──────────────────

export const RANKING_WEIGHTS = {
  deepStatisticalAnalysis:   0.09,  // advanced metrics (xG / shot quality) — stats aggregator
  allDataMesh:               0.09,  // multi-source mesh coverage + league-anchor depth
  stats:                     0.09,  // backing-stat evidence; hitRate/calibration is only one part
  tacticalAnalysis:          0.08,  // H2H, formations, venue
  matchImportance:           0.08,  // derby / title race / relegation / knockout
  playerVsPlayerForms:       0.08,  // injuries + formation duels
  deepStatisticalVector:     0.08,  // per-team deep profile (λ vector) support
  zeroBias:                  0.08,  // neutralise home/away favouritism
  form:                      0.08,  // team form momentum
  conditionalLambda:         0.08,  // λ conditioned on real canonical stats
  poisson:                   0.08,  // Poisson tail win probability
  statisticsAllStatesFilled: 0.09,  // canonical stats completeness (all fields)
} as const;

/** Factor keys — mirror the fields of RANKING_WEIGHTS. */
export type FactorKey = keyof typeof RANKING_WEIGHTS;

/** Human-readable factor names — the exact keys used by the API `factors` map. */
export const FACTOR_LABELS: Record<FactorKey, string> = {
  deepStatisticalAnalysis:   "Deep statistical analysis",
  allDataMesh:               "All data mesh",
  stats:                     "Stats",
  tacticalAnalysis:          "Tactical analysis",
  matchImportance:           "Match importance",
  playerVsPlayerForms:       "Player vs player forms",
  deepStatisticalVector:     "Deep statistical vector",
  zeroBias:                  "Zero bias",
  form:                      "Form",
  conditionalLambda:         "Conditional λ values",
  poisson:                   "Poisson",
  statisticsAllStatesFilled: "Statistics all states filled",
};

const MIN_CALIBRATION_HIT_RATE = 0.85;
/** Sub-85% calibration reference floor. Top-10 membership no longer uses it
 *  (ordering is pure hit rate); it still gates Rank E Vault qualification and
 *  is reported to the confidence gate as the backfill-picks count. */
const MIN_BACKFILL_CALIBRATION_HIT_RATE = 0.55;

/**
 * Minimum Vault-integrity gates (0..4) a served A–D pick must pass to enter
 * the Top feed — a hard, fail-closed eligibility filter (see
 * vaultIntegrityStatus). Defaults to all 4 gates; override without a code
 * change via the VAULT_FEED_MIN_GATES environment variable (clamped 0..4;
 * 0 disables the filter).
 */
export function vaultFeedMinGates(): number {
  const raw = typeof process !== "undefined" && process.env
    ? process.env.VAULT_FEED_MIN_GATES
    : undefined;
  if (raw === undefined || raw.trim() === "") return 4;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? clamp(Math.round(parsed), 0, 4) : 4;
}

// ─── Under 4.5 probability calibration (Part 2) ──────────────────────────────
// Raw hit rates above this floor are penalised for Under 4.5 (Total or Team)
// markets so the ranking stops overvaluing their extreme probabilities.
const UNDER45_CALIBRATION_FLOOR = 0.93;
/** Share of the excess above the floor that is removed from the hit rate
 *  (adjusted = raw − (raw − floor) × penalty). */
const UNDER45_CALIBRATION_PENALTY = 0.4;

const ALL_FACTOR_KEYS: FactorKey[] = Object.keys(RANKING_WEIGHTS) as FactorKey[];

// ─── Verifiability ────────────────────────────────────────────────────────────

// Markets that ESPN boxscore CANNOT confirm — they always produce PENDING picks.
// They are still evaluated and ranked (nothing is dropped from the ranking),
// but only verifiable markets occupy Top-N slots.
const UNVERIFIABLE_PATTERNS = [
  "Throw-ins", "Goal Kicks", "Possession / Metrics",
  "Goal Sequence", "Advanced Events",
  "1st Half Goals", "2nd Half Goals",
  "Exact", "Correct Score",
  "4 or more Goals", "4+ Goals",
  "Penalty Awarded", "Red Card Shown",
  "HT/FT", "Race to", "Consecutive Goals",
  "Comeback Win", "Win to Nil",
  "At Least 3 Goals After", "Goal in Both Halves",
  "BTTS & Over",
  // Player props: no registered source publishes player-level match stats,
  // so they can never be verified or locked (docs/PLAYER_PROPS_DECISION.md).
  "Scorer", "Brace", "Player Props", "Assists O/U", "Player To", "To Assist",
];

const VERIFIABLE = new Set([
  "Goals", "Corners", "Yellow Cards", "Shots on Target",
  "Shots Towards Goal", "Saves",
  "Match Result", "Double Chance", "Draw No Bet / Asian Handicap",
]);

// ─── Chip-only markets (never ranked) ─────────────────────────────────────────
//
// Markets in these families are scored EXACTLY like every other market (they
// pass through the same 12-factor composite in `scoreMarket`) but are excluded
// from ALL ranked output arrays — top1 / top3 / top5 / top10 in every ranking
// mode. They are only reachable through the dedicated UI chip (🎯 Consecutive
// Goals) in the match detail panel. The factor breakdown and composite score
// are still attached to every scored market so the chip view can render them.
export const RANKING_EXCLUDED_FAMILIES = ["Consecutive Goals"] as const;

/** True when a market must never occupy a Top-N / ranked output slot. */
export function isRankingExcluded(m: Market): boolean {
  return (RANKING_EXCLUDED_FAMILIES as readonly string[]).includes(m.family);
}

const GIANT_CLUBS = new Set([
  "Real Madrid",
  "Barcelona",
  "Atletico Madrid",
  "Bayern Munich",
  "Borussia Dortmund",
  "PSG",
  "Manchester City",
  "Liverpool",
  "Arsenal",
  "Chelsea",
  "Manchester United",
  "Tottenham",
  "Juventus",
  "Inter Milan",
  "AC Milan",
  "Napoli",
]);

const GIANT_CLUB_ALIASES: Record<string, string> = {
  "real madrid cf": "Real Madrid",
  "fc barcelona": "Barcelona",
  "barca": "Barcelona",
  "atletico madrid": "Atletico Madrid",
  "club atletico de madrid": "Atletico Madrid",
  "atletico": "Atletico Madrid",
  "atleti": "Atletico Madrid",
  "fc bayern munchen": "Bayern Munich",
  "bayern": "Bayern Munich",
  "bvb": "Borussia Dortmund",
  "dortmund": "Borussia Dortmund",
  "paris saint germain": "PSG",
  "paris sg": "PSG",
  "manchester city": "Manchester City",
  "man city": "Manchester City",
  "mancity": "Manchester City",
  "manchester united": "Manchester United",
  "man united": "Manchester United",
  "man utd": "Manchester United",
  "tottenham hotspur": "Tottenham",
  "spurs": "Tottenham",
  "juve": "Juventus",
  "juventus fc": "Juventus",
  "inter": "Inter Milan",
  "inter milano": "Inter Milan",
  "internazionale": "Inter Milan",
  "fc internazionale milano": "Inter Milan",
  "milan": "AC Milan",
  "ssc napoli": "Napoli",
};

function isVerifiable(m: Market): boolean {
  // Case-insensitive: book-style names ("Anytime goalscorer") must hit the
  // same exclusions as engine-style names ("Anytime Goalscorer").
  const name = m.name.toLowerCase();
  if (UNVERIFIABLE_PATTERNS.some((p) => name.includes(p.toLowerCase()) || m.family === p)) return false;
  if (m.name === "Both Teams To Score") return true;
  if (m.name.includes("Clean Sheet")) return true;
  if (m.name.startsWith("Match Result")) return true;
  if (m.name.includes("Double Chance")) return true;
  if (m.name.includes("Draw No Bet")) return true;
  if (VERIFIABLE.has(m.family)) return true;
  const fam = m.family.toLowerCase().replace(/_/g, " ");
  return fam === "goals" || fam === "match result" || fam === "corners"
    || fam === "yellow cards" || fam === "cards" || fam === "shots on target"
    || fam === "shots towards goal" || fam === "shots" || fam === "saves";
}

// ─── Name / team helpers ──────────────────────────────────────────────────────

function teamMentions(text: string, teamName: string): boolean {
  if (!teamName) return false;
  if (text.includes(teamName)) return true;
  const first = teamName.split(/\s+/).find((t) => t.length >= 4);
  return !!first && text.includes(first);
}

/** Which side (if any) a market's name is specific to. */
function marketSide(m: Market, homeName: string, awayName: string): "home" | "away" | "total" {
  const hn = teamMentions(m.name, homeName);
  const an = teamMentions(m.name, awayName);
  if (hn && !an) return "home";
  if (an && !hn) return "away";
  return "total";
}

function normalizeClubName(name: string): string {
  return name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function isGiantClub(name: string): boolean {
  if (!name) return false;
  if (GIANT_CLUBS.has(name)) return true;
  const normalized = normalizeClubName(name);
  const canonical = GIANT_CLUB_ALIASES[normalized];
  if (canonical) return GIANT_CLUBS.has(canonical);
  for (const giant of GIANT_CLUBS) {
    if (normalizeClubName(giant) === normalized) return true;
  }
  return false;
}

function isBlockedTeamSpecificUnder35Goals(
  m: Market,
  homeName: string,
  awayName: string,
): boolean {
  if (!isUnderSelection(m)) return false;
  const lineMatch = m.name.match(/Goals O\/U\s+([\d.]+)/);
  if (!lineMatch || Math.abs(Number(lineMatch[1]) - 3.5) > 1e-9) return false;

  const side = marketSide(m, homeName, awayName);
  if (side === "total") return false;

  const teamName = side === "home" ? homeName : awayName;
  return !isGiantClub(teamName);
}

// Note: only true Over/Under selections carry a directional form/tactical
// signal. "Yes"/"No" markets (BTTS, Clean Sheet, Penalty, Red Card) are
// directionally ambiguous and are treated as neutral in those factors.
function isOverSelection(m: Market): boolean {
  return m.selection.startsWith("Over");
}
function isUnderSelection(m: Market): boolean {
  return m.selection.startsWith("Under");
}

// ─── Calibration helper (Part 2) ─────────────────────────────────────────────

/** Total Goals or Team Goals "Under 4.5" (calibration-penalty target, Part 2). */
function isUnder45Goals(m: Market): boolean {
  if (!isUnderSelection(m)) return false;
  const lineMatch = m.name.match(/Goals O\/U\s+([\d.]+)/);
  if (!lineMatch) return false;
  const line = Number(lineMatch[1]);
  return Number.isFinite(line) && Math.abs(line - 4.5) < 1e-9;
}

interface HitRateCalibration {
  /** Hit rate used for ranking (calibration factor + loss-probability tiebreak). */
  effective: number;
  /** True when the Under 4.5 overconfidence penalty was applied. */
  adjusted: boolean;
}

/**
 * Part 2 — Under 4.5 (Total or Team) probability calibration.
 *
 * Extremely high raw hit rates (> 0.93) are pulled down toward the empirical
 * floor before ranking:
 *
 *     adjusted = raw − (raw − 0.93) × 0.4
 *
 * e.g. 0.99 → 0.966 and 0.98 → 0.96, so the engine stops overvaluing these
 * markets in the calibration factor and the loss-probability tiebreak.
 */
function calibratedUnder45HitRate(m: Market): HitRateCalibration {
  if (!isUnder45Goals(m) || m.hitRate <= UNDER45_CALIBRATION_FLOOR) {
    return { effective: m.hitRate, adjusted: false };
  }
  const effective = m.hitRate - (m.hitRate - UNDER45_CALIBRATION_FLOOR) * UNDER45_CALIBRATION_PENALTY;
  return { effective, adjusted: true };
}

// ─── Canonical stats integration (Part 3) ────────────────────────────────────
//
// The selector is the consumption point for CanonicalMatchStats. When the
// caller supplies `opts.stats`, every λ value is grounded in REAL match stats
// (xG / goals for the goal λ, corners / cards / shots / SOT / fouls / offsides
// / saves / throw-ins from their respective fields) — the xG- and form-model
// estimates are only kept where no source provided a value. Each stat-backed
// market then gets a `statConfidence` multiplier on the λ factor's weight:
//   1.0  → the market's stat is present for both teams (full weight), or
//   0.5  → the stat is missing, so the market falls back to the historical
//          league average (avgCornersPerGame / avgCardsPerGame, or the caller's
//          league-prior model) and the λ factor's weight is halved.

/** Which TeamStats field settles a given market (for stat-confidence). */
export function statFieldFor(m: Market): StatKey | null {
  const fam = m.family.toLowerCase().replace(/_/g, " ");
  const name = m.name.toLowerCase();
  if (fam.includes("corner") || name.includes("corner")) return "corners";
  if (fam.includes("card") || name.includes("cards")) return "yellowCards";
  if (name.includes("gk saves") || name.includes("total saves") || fam.includes("save")) return "saves";
  if (name.includes("shots on target") || name.includes("total sot") || name.includes(" sot ")) return "shotsOnTarget";
  if (name.includes("shots") || fam.includes("shot")) return "shots";
  if (name.includes("foul")) return "fouls";
  if (name.includes("offside")) return "offsides";
  if (name.includes("throw-in")) return "throwIns";
  if (name.includes("goal kick")) return "goalKicks";
  if (name.includes("possession")) return "possession";
  if (name.includes("passes") || fam.includes("pass")) return "passes";
  if (name.includes("goal") && fam.includes("goal")) return "goals";
  return null;
}

/** 1.0 when the market's stat is real for both teams; 0.5 when it fell back. */
export function statConfidenceFor(
  m: Market,
  stats: CanonicalMatchStats | null | undefined,
): number {
  if (!stats) return 1; // no canonical stats supplied → legacy full-weight behaviour
  const field = statFieldFor(m);
  if (!field) return 1; // market not settled by a specific stat → no modulation
  const hv = stats.home[field];
  const av = stats.away[field];
  return hv !== null && av !== null ? 1 : 0.5;
}

/** True when the market's backing stat is missing and the fallback is in play. */
export function statFellBack(m: Market, stats: CanonicalMatchStats | null | undefined): boolean {
  return statConfidenceFor(m, stats) === 0.5;
}

/** Override a LambdaSet with real canonical stats where available. */
export function effectiveLambdas(
  lam: LambdaSet,
  stats: CanonicalMatchStats | null | undefined,
): LambdaSet {
  if (!stats) return lam;
  const h = stats.home;
  const a = stats.away;

  const resolvePair = (
    realH: number | null,
    realA: number | null,
    modelH: number,
    modelA: number,
    avgH: number | null = null,
    avgA: number | null = null,
  ): [number, number] => {
    const hh = realH ?? avgH ?? null;
    const aa = realA ?? avgA ?? null;
    if (hh !== null && aa !== null) return [hh, aa];
    if (hh !== null) return [hh, modelA];
    if (aa !== null) return [modelH, aa];
    return [modelH, modelA];
  };

  const [homeGoals, awayGoals] = resolvePair(h.xg ?? h.goals, a.xg ?? a.goals, lam.homeGoals, lam.awayGoals);
  const [homeCorners, awayCorners] = resolvePair(
    h.corners, a.corners, lam.homeCorners, lam.awayCorners,
    h.avgCornersPerGame, a.avgCornersPerGame,
  );
  const [homeCards, awayCards] = resolvePair(
    h.yellowCards, a.yellowCards, lam.homeCards, lam.awayCards,
    h.avgCardsPerGame, a.avgCardsPerGame,
  );
  const [homeSot, awaySot] = resolvePair(h.shotsOnTarget, a.shotsOnTarget, lam.homeSot, lam.awaySot);
  const [homeShots, awayShots] = resolvePair(h.shots, a.shots, lam.homeShots, lam.awayShots);
  const [homeOffsides, awayOffsides] = resolvePair(h.offsides, a.offsides, lam.homeOffsides, lam.awayOffsides);
  const [homeSaves, awaySaves] = resolvePair(h.saves, a.saves, lam.homeSaves, lam.awaySaves);
  const [homeThrowIns, awayThrowIns] = resolvePair(h.throwIns, a.throwIns, lam.homeThrowIns, lam.awayThrowIns);
  const [homeFouls, awayFouls] = resolvePair(h.fouls, a.fouls, lam.homeFouls, lam.awayFouls);
  const [homeGoalKicks, awayGoalKicks] = resolvePair(h.goalKicks, a.goalKicks, lam.homeGoalKicks, lam.awayGoalKicks);
  const [interceptionsHome, interceptionsAway] = resolvePair(
    h.interceptions, a.interceptions, lam.interceptionsHome, lam.interceptionsAway,
  );
  const [dribblingHome, dribblingAway] = resolvePair(
    h.dribbling, a.dribbling, lam.dribblingHome, lam.dribblingAway,
  );
  const passesTotal = h.passes !== null && a.passes !== null
    ? h.passes + a.passes
    : lam.passesTotal;

  return {
    ...lam,
    homeGoals, awayGoals,
    homeCorners, awayCorners,
    homeCards, awayCards,
    homeSot, awaySot,
    homeShots, awayShots,
    homeOffsides, awayOffsides,
    homeSaves, awaySaves,
    homeThrowIns, awayThrowIns,
    homeFouls, awayFouls,
    homeGoalKicks, awayGoalKicks,
    interceptionsHome, interceptionsAway,
    dribblingHome, dribblingAway,
    passesTotal,
  };
}

// ─── λ resolver ───────────────────────────────────────────────────────────────

function lambdaFor(m: Market, lam: LambdaSet, homeName: string, awayName: string): number | null {
  const n   = m.name;
  const sum = (a: number, b: number) => a + b;
  if (n.includes("Total Goals"))          return sum(lam.homeGoals,    lam.awayGoals);
  if (teamMentions(n, homeName) && n.includes("Goals")) return lam.homeGoals;
  if (teamMentions(n, awayName) && n.includes("Goals")) return lam.awayGoals;
  if (n.includes("Total Corners"))        return sum(lam.homeCorners,  lam.awayCorners);
  if (teamMentions(n, homeName) && n.includes("Corners")) return lam.homeCorners;
  if (teamMentions(n, awayName) && n.includes("Corners")) return lam.awayCorners;
  if (n.includes("Total Cards"))          return sum(lam.homeCards,    lam.awayCards);
  if (teamMentions(n, homeName) && n.includes("Cards")) return lam.homeCards;
  if (teamMentions(n, awayName) && n.includes("Cards")) return lam.awayCards;
  if (n.includes("Total SOT"))            return sum(lam.homeSot,      lam.awaySot);
  if (teamMentions(n, homeName) && n.includes("SOT")) return lam.homeSot;
  if (teamMentions(n, awayName) && n.includes("SOT")) return lam.awaySot;
  if (n.includes("Total Shots"))          return sum(lam.homeShots,    lam.awayShots);
  if (teamMentions(n, homeName) && n.includes("Shots")) return lam.homeShots;
  if (teamMentions(n, awayName) && n.includes("Shots")) return lam.awayShots;
  if (n.includes("Total Offsides"))       return sum(lam.homeOffsides, lam.awayOffsides);
  if (n.includes("Total Saves"))          return sum(lam.homeSaves,    lam.awaySaves);
  if (teamMentions(n, homeName) && n.includes("GK Saves")) return lam.homeSaves;
  if (teamMentions(n, awayName) && n.includes("GK Saves")) return lam.awaySaves;
  return null;
}

// ─── Poisson tail / σ-cushion ─────────────────────────────────────────────────

function tailRisk(m: Market, lambda: number): number {
  const lineMatch = m.name.match(/O\/U\s+([\d.]+)/);
  if (!lineMatch) return 1 - m.hitRate;
  const line      = Number(lineMatch[1]);
  const isOver    = m.selection.startsWith("Over");
  // The first integer strictly above the line; equality is a push, not an Over win.
  const threshold = Math.floor(line) + 1;
  let overMass = 0;
  for (let k = threshold; k <= threshold + 40; k++) overMass += poissonPmf(k, lambda);
  overMass = Math.max(0, Math.min(1, overMass));
  if (isOver) return 1 - overMass;
  // Under wins only below the line. At an integer line, equality belongs to
  // the push mass and must remain in Under's risk (not its win probability).
  const equalityMass = Number.isInteger(line) ? poissonPmf(line, lambda) : 0;
  return Math.max(0, Math.min(1, overMass + equalityMass));
}

function sigmaCushion(lambda: number, line: number): number {
  return Math.abs(lambda - line) / Math.sqrt(Math.max(0.5, lambda));
}

/** Parse the "O/U X(.5)" line out of a market name (null when absent). */
function lineOf(m: Market): number | null {
  const lineMatch = m.name.match(/O\/U\s+([\d.]+)/);
  if (!lineMatch) return null;
  const line = Number(lineMatch[1]);
  return Number.isFinite(line) ? line : null;
}

/**
 * Directional support of an expected total against an O/U line (0..1).
 * The margin is expressed relative to the expectation itself, so a line far
 * below (above) the expectation scores near 1 for Over (Under) and near 0
 * for the opposite side; a line sitting on the expectation scores ~0.5.
 */
function supportScore(expectedTotal: number, line: number, over: boolean): number {
  const margin = (expectedTotal - line) / Math.max(1.0, expectedTotal);
  return over ? clamp(0.5 + margin, 0, 1) : clamp(0.5 - margin, 0, 1);
}

/**
 * Directional support of a home/away strength share (0..1, home perspective)
 * for a result-market selection (Win / Draw / Double Chance).
 */
function resultShareScore(m: Market, homeShare: number, homeName: string, awayName: string): number {
  const sel = m.selection;
  if (sel === "Draw") return clamp(1 - Math.abs(homeShare - 0.5) * 3, 0, 1);
  if (sel.includes("(1X)") || sel === "1X") return clamp(0.6 + (homeShare - 0.5) * 1.5, 0, 1);
  if (sel.includes("(X2)") || sel === "X2") return clamp(0.6 + (0.5 - homeShare) * 1.5, 0, 1);
  if (sel.includes("(12)") || sel === "12") return clamp(0.55 + Math.abs(homeShare - 0.5) * 2, 0, 1);
  if (teamMentions(sel, homeName)) return clamp(0.5 + (homeShare - 0.5) * 2, 0, 1);
  if (teamMentions(sel, awayName)) return clamp(0.5 + (0.5 - homeShare) * 2, 0, 1);
  return 0.5;
}

/** True for result-type markets (1X2 / Double Chance / DNB / AH). */
function isResultMarket(m: Market): boolean {
  return /Match Result|Double Chance|Draw No Bet|Asian Handicap/i.test(m.name);
}

/**
 * Home/away expected-value pair for the market's stat family (null when the
 * market has no direct λ-pair mapping). Always [home, away] — consumers pick
 * the relevant side themselves. Feeds the deep-vector factor.
 */
function lambdaPairFor(m: Market, lam: LambdaSet): [number, number] | null {
  const n = m.name;
  if (n.includes("Goal Kick"))                     return [lam.homeGoalKicks, lam.awayGoalKicks];
  if (n.includes("Goals"))                         return [lam.homeGoals,     lam.awayGoals];
  if (n.includes("Corners"))                       return [lam.homeCorners,   lam.awayCorners];
  if (n.includes("Cards"))                         return [lam.homeCards,     lam.awayCards];
  if (n.includes("SOT"))                           return [lam.homeSot,       lam.awaySot];
  if (n.includes("Shots"))                         return [lam.homeShots,     lam.awayShots];
  if (n.includes("Offsides"))                      return [lam.homeOffsides,  lam.awayOffsides];
  if (n.includes("Saves"))                         return [lam.homeSaves,     lam.awaySaves];
  if (n.includes("Throw-ins"))                     return [lam.homeThrowIns,  lam.awayThrowIns];
  if (n.includes("Fouls"))                         return [lam.homeFouls,     lam.awayFouls];
  return null;
}

// ─── Ranking context (optional enrichment data) ───────────────────────────────

/** Recent-form signal for one team (ESPN form / recent results). */
export interface TeamFormSignal {
  teamName: string;
  games:    number;
  gfAvg:    number;
  gaAvg:    number;
  points:   number;
}

/** Tactical matchup context. */
export interface TacticalContext {
  neutralSite?:    boolean;
  homeFormation?:  string | null;
  awayFormation?:  string | null;
  h2hGames?:       number;
  h2hGoalsAvg?:    number | null;
  /**
   * Historical head-to-head results from the perspective of the CURRENT
   * fixture's home team ("HomeWin" = current home team won that meeting).
   * Provided by the multi-source aggregator (oracle.ts) when available.
   */
  h2hResults?:     Array<"HomeWin" | "Draw" | "AwayWin"> | null;
}

/** Match importance flags. */
export interface ImportanceContext {
  derby?:      boolean;
  titleRace?:  boolean;
  relegation?: boolean;
  knockout?:   boolean;
  friendly?:   boolean;
}

/** Injury/suspension severity for one team. */
export interface TeamInjuryContext {
  teamName?:          string;
  dataAvailable?:     boolean;
  fullSquadAvailable?: boolean;
  startersOut?:       number | null;
  /** Alias accepted from lineup feeds that use a more explicit field name. */
  confirmedStartersOut?: number | null;
  topScorerOut?:      boolean;
  mainPlaymakerOut?:  boolean;
  startingGkOut?:     boolean;
  keyPlayersOut?:     boolean;
  confirmedOut?:      string[];
}

/** Injury context for both teams. */
export interface InjuryContext {
  home?: TeamInjuryContext | null;
  away?: TeamInjuryContext | null;
}

/** Six-hour market movement context. Percent values are nonnegative absolute percentages and must come from a source-confirmed six-hour window. */
export interface MarketVolatilityContext {
  dataAvailable?:       boolean;
  stable?:              boolean;
  /** Direction observed over the source-confirmed six-hour window. */
  direction?:           "shortening" | "drifting" | "stable" | null;
  maxMovePctLast6h?:    number | null;
  marketMovePctLast6h?: Record<string, number | null | undefined>;
}

/** Weather / pitch condition context. */
export interface WeatherContext {
  dataAvailable?: boolean;
  condition?:     string | null;
  pitch?:         string | null;
  score?:         number | null;
}

/** Optional enrichment passed into the selector (all fields optional). */
export interface RankingContext {
  homeForm?:          TeamFormSignal | null;
  awayForm?:          TeamFormSignal | null;
  tactical?:          TacticalContext | null;
  importance?:        ImportanceContext | null;
  leagueSlug?:        string;
  odds?:              OddsInfo | null;
  injury?:            InjuryContext | null;
  marketVolatility?:  MarketVolatilityContext | null;
  weather?:           WeatherContext | null;
}

/** League-table context for one team. Kept for API compatibility with oracle.ts. */
export interface TeamTableInfo {
  position?:   number;
  leagueSize?: number;
}

/**
 * Provenance of the real data used for this match — feeds the source-priority
 * component of the match-level confidence gate.
 *
 * High-priority feeds (ESPN / SportScore / StatsBomb) are treated as high
 * confidence; official league APIs as medium; lower-confidence free/context
 * feeds (including TheSportsDB in its separate legacy context paths) and
 * backfill aggregators such as the API-Football free tier.
 */
export interface SourceQualityContext {
  /** Highest-priority source that contributed at least one real field. */
  primarySource?:       string | null;
  /** Every source that contributed at least one real field. */
  contributingSources?: string[] | null;
  /** 0..1 share of the enrichment fields that real sources actually filled. */
  fieldCoverage?:       number | null;
  /** Explicit 0..1 override of the source component (skips tier lookup). */
  score?:               number | null;
}

/** What the gate should do when a match scores below the confidence threshold. */
export type ConfidencePolicy =
  /** Keep the full Top-10 and only attach the confidence block (UI warning). */
  | "flag"
  /** Reduce the response to the Top-N safest picks (default N = 3). */
  | "trim"
  /** Return no picks at all for this match. */
  | "skip";

/** Tuning knobs for the match-level confidence gate. */
export interface ConfidenceOptions {
  /** Below this score the match is "low confidence" (default 0.75). */
  threshold?:              number;
  /** Below this score the match is skipped entirely (default 0.50). */
  skipThreshold?:          number;
  /** Action for low-confidence matches (default "flag" — non-breaking). */
  policy?:                 ConfidencePolicy;
  /** How many picks a trimmed low-confidence match returns (default 3). */
  lowConfidencePickCount?: number;
  /** Set false to disable the gate entirely (still reports the score). */
  enabled?:                boolean;
}

/** Options passed to the selector. */
export interface SelectOptions {
  homeTable?:     TeamTableInfo;
  awayTable?:     TeamTableInfo;
  context?:       RankingContext;
  /**
   * Canonical match stats from the multi-source aggregator (Part 3). When
   * present, the λ for every stat-backed market is grounded in real values and
   * each market's λ-factor weight is multiplied by its stat-confidence.
   */
  stats?:         CanonicalMatchStats | null;
  /** Which feeds supplied the real data (source-priority confidence input). */
  sourceQuality?: SourceQualityContext;
  /** Confidence-gate configuration (threshold / policy). */
  confidence?:    ConfidenceOptions;
  /** Ranking mode: A = Classic, B = 12-factor, C = Hybrid, D = Consensus, E = Vault; default B. */
  rankingMode?:  RankingMode;
  /**
   * Real per-family λ disagreement band captured with the λ builder (never
   * synthetic jitter). Drives the SAFEST LOCK's worst-case leg; absent in
   * old results → band 0 (no measurable disagreement recorded).
   */
  lambdaUncertainty?: LambdaUncertaintyBand;
  /**
   * Internal escape hatch for the hard Vault-integrity feed filter. Rank E
   * leader probes must not use it: unanimity is evaluated against the same
   * integrity-filtered A–D ranking results, before response-level withholding.
   */
  bypassVaultIntegrityFilter?: boolean;
  /**
   * Internal strict-probe control. The default enables the A–D provisional
   * statistical fallback only after the active integrity filter returns zero.
   * Rank E sets this to false for its A–D unanimity probes; this never disables
   * or bypasses the integrity filter itself.
   */
  allowVaultIntegrityFallback?: boolean;
}

// ─── Factor scorers (each returns a 0..1 score + optional gap log) ────────────

interface FactorResult {
  score: number;
  gap?:   string;
  /**
   * false → the factor's underlying DATA is unavailable for this match, so the
   * factor is excluded from the composite and its weight is redistributed
   * proportionally across the available factors (never a neutral stand-in).
   * Defaults to true; partial data still counts as available.
   */
  available?: boolean;
}

// ─── 12-factor scorers ────────────────────────────────────────────────────────
// Each scorer returns a 0..1 score from REAL data only. `available: false`
// means the factor's underlying data is missing for this match — the factor is
// then EXCLUDED from the composite and its weight redistributed across the
// remaining factors (no simulated stand-ins, ever).

/** Total canonical fields that can be filled (numeric home+away + cleanSheet). */
const TOTAL_CANONICAL_FIELDS = STAT_FIELDS.length * 2 + 2;

/** Advanced-metric fields driving the deep-statistical factors. */
const DEEP_VECTOR_FIELDS: StatKey[] = [
  "xg", "xgPerShot", "shots", "shotsOnTarget", "corners",
  "yellowCards", "possession", "passes", "saves",
];

/** Factor 11 — Poisson: P(selection wins) under the Poisson model. */
function scorePoisson(
  m: Market, lam: LambdaSet, homeName: string, awayName: string,
): FactorResult {
  const lambda = lambdaFor(m, lam, homeName, awayName);
  if (lambda === null) {
    return {
      score: 0.5,
      available: false,
      gap: "no direct λ→selection mapping (non event-rate market) — Poisson factor excluded, weight redistributed",
    };
  }
  // P(selection wins) under Poisson(λ): 1 - tail risk of the selected side.
  const winProb = 1 - tailRisk(m, lambda);
  return { score: clamp(winProb, 0, 1) };
}

/** Factor 10 — Conditional λ values: margin of the real-stat-conditioned λ. */
function scoreConditionalLambda(
  m: Market,
  effLam: LambdaSet,
  stats: CanonicalMatchStats | null,
  homeName: string,
  awayName: string,
): FactorResult {
  const lambda = lambdaFor(m, effLam, homeName, awayName);
  if (lambda === null) {
    return {
      score: 0.5,
      available: false,
      gap: "no λ mapping — conditional-λ factor excluded, weight redistributed",
    };
  }
  const line = lineOf(m);
  if (line === null) {
    return {
      score: 0.5,
      available: false,
      gap: "no O/U line — conditional-λ factor excluded, weight redistributed",
    };
  }
  // Conditioning requires the market's backing stat to be REAL in the canonical
  // stats; without it the λ fell back to model/league priors and cannot vote.
  if (stats !== null && statConfidenceFor(m, stats) !== 1) {
    return {
      score: 0.5,
      available: false,
      gap: "backing stat missing from the aggregator — λ not conditioned on real data, factor excluded, weight redistributed",
    };
  }
  const margin = (lambda - line) / Math.sqrt(Math.max(0.5, lambda));
  const dir = isOverSelection(m) ? 1 : isUnderSelection(m) ? -1 : 0;
  if (dir === 0) {
    return {
      score: 0.5,
      available: false,
      gap: "non O/U selection — conditional-λ factor excluded, weight redistributed",
    };
  }
  return { score: clamp(0.5 + dir * margin * 0.25, 0, 1) };
}

/** Factor 1 — Deep statistical analysis: advanced-metric support (xG / shots). */
function scoreDeepStatisticalAnalysis(
  m: Market,
  stats: CanonicalMatchStats | null,
  homeName: string,
  awayName: string,
): FactorResult {
  if (!stats) {
    return {
      score: 0.5,
      available: false,
      gap: "no canonical stats — deep statistical analysis excluded, weight redistributed",
    };
  }
  const h = stats.home, a = stats.away;

  // Result markets: deep xG share decides the directional support.
  if (isResultMarket(m)) {
    if (h.xg === null || a.xg === null) {
      return {
        score: 0.5,
        available: false,
        gap: "xG missing — deep statistical analysis excluded, weight redistributed",
      };
    }
    const share = h.xg / Math.max(0.1, h.xg + a.xg);
    return { score: resultShareScore(m, share, homeName, awayName) };
  }

  // Advanced metric per market family: xG for goals, shot quality for shots/SOT,
  // the backing stat itself for the remaining event families.
  const name = m.name.toLowerCase();
  let metric: "xg" | "shotsOnTarget" | "shots" | StatKey | null = null;
  if (name.includes("goal") && !name.includes("goal kick")) metric = "xg";
  else if (name.includes("sot") || name.includes("shots on target")) metric = "shotsOnTarget";
  else if (name.includes("shot")) metric = "shots";
  else metric = statFieldFor(m);
  if (!metric) {
    return {
      score: 0.5,
      available: false,
      gap: "no advanced metric for this market — deep statistical analysis excluded, weight redistributed",
    };
  }

  const hv = h[metric], av = a[metric];
  // xG fall-back chain: xg → goals (real scored/conceded grounding).
  const hh = hv ?? (metric === "xg" ? h.goals : null);
  const aa = av ?? (metric === "xg" ? a.goals : null);
  if (hh === null || aa === null) {
    return {
      score: 0.5,
      available: false,
      gap: `advanced metric '${metric}' missing — deep statistical analysis excluded, weight redistributed`,
    };
  }

  const line = lineOf(m);
  const side = marketSide(m, homeName, awayName);
  if (isResultMarket(m) || line === null) {
    const share = hh / Math.max(0.1, hh + aa);
    return { score: resultShareScore(m, share, homeName, awayName) };
  }
  const expected = side === "home" ? hh : side === "away" ? aa : hh + aa;
  return { score: supportScore(expected, line, isOverSelection(m)) };
}

/** Factor 7 — Deep statistical vector: richness of the advanced-metric vector. */
function scoreDeepStatisticalVector(stats: CanonicalMatchStats | null): FactorResult {
  if (!stats) {
    return {
      score: 0.5,
      available: false,
      gap: "no canonical stats — deep statistical vector excluded, weight redistributed",
    };
  }
  let filled = 0;
  for (const f of DEEP_VECTOR_FIELDS) {
    if (stats.home[f] !== null) filled++;
    if (stats.away[f] !== null) filled++;
  }
  const total = DEEP_VECTOR_FIELDS.length * 2;
  if (filled === 0) {
    return {
      score: 0.5,
      available: false,
      gap: "deep statistical vector empty — factor excluded, weight redistributed",
    };
  }
  return { score: clamp(filled / total, 0, 1) };
}

/** Factor 12 — Statistics all states filled: canonical completeness share. */
function scoreStatisticsAllStatesFilled(stats: CanonicalMatchStats | null): FactorResult {
  if (!stats) {
    return {
      score: 0.5,
      available: false,
      gap: "no canonical stats — statistics-all-states-filled excluded, weight redistributed",
    };
  }
  const filled = nonNullFieldCount(stats);
  if (filled === 0) {
    return {
      score: 0.5,
      available: false,
      gap: "aggregator returned no filled stat fields — factor excluded, weight redistributed",
    };
  }
  return { score: clamp(filled / TOTAL_CANONICAL_FIELDS, 0, 1) };
}

/** Factor 2 — All data mesh: breadth of the multi-source real-data mesh. */
function scoreAllDataMesh(
  context: RankingContext | null,
  stats: CanonicalMatchStats | null,
  opts?: SelectOptions,
): FactorResult {
  const components: number[] = [];
  const gaps: string[] = [];

  // (a) Number of independent real sources that contributed to this match.
  const named = new Set<string>();
  const sq = opts?.sourceQuality ?? null;
  if (sq?.primarySource) named.add(sq.primarySource.toLowerCase());
  for (const s of sq?.contributingSources ?? []) named.add(s.toLowerCase());
  if (stats?.metadata.source) named.add(stats.metadata.source.toLowerCase());
  named.delete("");
  if (named.size > 0) {
    components.push(clamp(named.size / 5, 0, 1)); // 5+ independent feeds = full mesh
  } else {
    gaps.push("no contributing sources recorded");
  }

  // (b) Share of the enrichment contract the mesh actually filled.
  if (typeof sq?.fieldCoverage === "number" && Number.isFinite(sq.fieldCoverage)) {
    components.push(clamp(sq.fieldCoverage, 0, 1));
  } else {
    gaps.push("field coverage unknown");
  }

  // (c) League-anchor depth — dedicated empirical baseline vs proxy.
  const slug = context?.leagueSlug;
  if (slug) {
    if (LEAGUE_ANCHORS[slug]) components.push(1.0);
    else if (getAnchors(slug)) components.push(0.65);
    else components.push(0.35);
  } else {
    gaps.push("league slug missing");
  }

  if (components.length === 0) {
    return {
      score: 0.5,
      available: false,
      gap: `${gaps.join("; ")} — all-data-mesh factor excluded, weight redistributed`,
    };
  }
  const score = components.reduce((s, v) => s + v, 0) / components.length;
  return { score: clamp(score, 0, 1), gap: gaps.length ? gaps.join("; ") : undefined };
}

/**
 * Factor 3 — Stats: the market's backing-stat evidence.
 *
 * The historical hit rate / calibration is ONLY ONE PART of this factor
 * (never allowed to dominate the composite on its own): when the stats
 * aggregator provides the market's real backing stat, the factor is a 50/50
 * blend of calibration and the directional stat evidence; without the real
 * stat it falls back to the calibration component alone (flagged as a gap).
 */
function scoreStats(
  m: Market,
  ctx: MatchVolatility,
  effectiveHitRate: number,
  stats: CanonicalMatchStats | null,
  homeName: string,
  awayName: string,
): FactorResult {
  // Calibration component — Under 4.5 markets with an extreme raw hit rate
  // (> 0.93) are scored with the penalised hit rate, every other market with
  // its empirical market-type reliability (0.4..1.0).
  const calibrationComponent =
    effectiveHitRate !== m.hitRate
      ? clamp(effectiveHitRate, 0, 1)
      : clamp(marketReliability(m, ctx), 0, 1);

  const field = statFieldFor(m);
  if (stats && field) {
    const hv = stats.home[field];
    const av = stats.away[field];
    if (hv !== null && av !== null) {
      const line = lineOf(m);
      if (line !== null && (isOverSelection(m) || isUnderSelection(m))) {
        const side = marketSide(m, homeName, awayName);
        const expected = side === "home" ? hv : side === "away" ? av : hv + av;
        const statComponent = supportScore(expected, line, isOverSelection(m));
        return { score: clamp(0.5 * calibrationComponent + 0.5 * statComponent, 0, 1) };
      }
      if (isResultMarket(m)) {
        const share = hv / Math.max(0.1, hv + av);
        const statComponent = resultShareScore(m, share, homeName, awayName);
        return { score: clamp(0.5 * calibrationComponent + 0.5 * statComponent, 0, 1) };
      }
    }
  }

  return {
    score: calibrationComponent,
    gap: "backing stat unavailable — Stats factor scored on calibration component only",
  };
}

/** Factor 9 — Form (player / team form momentum). */
function scoreForm(
  m: Market, homeName: string, awayName: string, context: RankingContext | null,
): FactorResult {
  const hf = context?.homeForm ?? null;
  const af = context?.awayForm ?? null;

  const momentum = (f: TeamFormSignal | null): number | null => {
    if (!f || f.games < 1) return null;
    const gd = f.gfAvg - f.gaAvg;
    const ppg = f.points / Math.max(1, f.games);
    const gdScore = clamp(gd / 2.5, -0.5, 0.5);
    const ppgScore = clamp((ppg - 1.5) / 3, -0.5, 0.5);
    return (gdScore + ppgScore) / 2; // -0.5..0.5
  };

  const hM = momentum(hf);
  const aM = momentum(af);
  if (hM === null && aM === null) {
    return {
      score: 0.5,
      available: false,
      gap: "team form data missing — form factor excluded, weight redistributed",
    };
  }
  const hm = hM ?? 0;
  const am = aM ?? 0;

  const side = marketSide(m, homeName, awayName);
  const over = isOverSelection(m);
  const under = isUnderSelection(m);
  const result = /Match Result|Double Chance|Draw No Bet|Asian Handicap/i.test(m.name);

  if (result) {
    // A pure draw selection is form-agnostic.
    if (m.selection === "Draw") return { score: 0.5 };
    const homeSel = teamMentions(m.selection, homeName);
    const awaySel = teamMentions(m.selection, awayName);
    if (homeSel && !awaySel) return { score: clamp(0.5 + (hm - am) * 0.5, 0, 1) };
    if (awaySel && !homeSel) return { score: clamp(0.5 + (am - hm) * 0.5, 0, 1) };
    return { score: 0.5 };
  }

  if (over) {
    const mom = side === "total" ? (hm + am) / 2 : side === "home" ? hm : am;
    return { score: clamp(0.5 + mom, 0, 1) };
  }
  if (under) {
    const mom = side === "total" ? (hm + am) / 2 : side === "home" ? hm : am;
    return { score: clamp(0.5 - mom, 0, 1) };
  }
  return { score: 0.5 };
}

/** Factor 4 — Tactical analysis (home/away, H2H, formation). */
function scoreTactical(
  m: Market, lam: LambdaSet, homeName: string, awayName: string, context: RankingContext | null,
): FactorResult {
  const tac = context?.tactical ?? null;
  let score = 0.5;
  const gaps: string[] = [];
  let hasSignal = false;

  const isGoals   = /Goals/.test(m.name);
  const isCorners = /Corners/.test(m.name);
  const isResult  = /Match Result|Draw No Bet|Asian Handicap/i.test(m.name);
  const isResultLike = isResult || /Double Chance/i.test(m.name);
  const over = isOverSelection(m);
  const under = isUnderSelection(m);

  // H2H scoring history — adjusts goal markets toward the historical pattern.
  const h2hUsable = !!tac && (tac.h2hGames ?? 0) >= 3;
  if (h2hUsable && tac?.h2hGoalsAvg != null) {
    hasSignal = true;
    const modelTotal = lam.homeGoals + lam.awayGoals;
    const ratio = tac.h2hGoalsAvg / Math.max(0.5, modelTotal);
    const adj = clamp(ratio - 1, -0.4, 0.4); // + = historically higher scoring
    if (isGoals) {
      if (over) score += adj * 0.5;
      if (under) score -= adj * 0.5;
    }
  }
  // H2H result dominance (real W/D/L strings from the multi-source aggregator,
  // from the perspective of the current fixture's home team).
  if (h2hUsable && tac?.h2hResults?.length) {
    hasSignal = true;
    const results = tac.h2hResults;
    const dominance =
      (results.filter((r) => r === "HomeWin").length -
        results.filter((r) => r === "AwayWin").length) / results.length; // -1..1
    if (isResultLike && dominance !== 0) {
      if (teamMentions(m.selection, homeName)) score += dominance * 0.15;
      if (teamMentions(m.selection, awayName)) score -= dominance * 0.15;
    }
  }
  if (!h2hUsable) gaps.push("H2H data missing");

  // Formation mismatch — goal/corner multipliers + home advantage.
  if (tac?.homeFormation && tac?.awayFormation) {
    hasSignal = true;
    try {
      const fmm = analyseFormationMismatch(tac.homeFormation, tac.awayFormation);
      if (isGoals) {
        if (over) score += (fmm.goalMultiplier - 1) * 0.5;
        if (under) score -= (fmm.goalMultiplier - 1) * 0.5;
      }
      if (isCorners) {
        if (over) score += (fmm.cornerMultiplier - 1) * 0.5;
        if (under) score -= (fmm.cornerMultiplier - 1) * 0.5;
      }
      if (isResult) {
        if (teamMentions(m.selection, homeName)) score += fmm.homeAdvantage * 0.5;
        if (teamMentions(m.selection, awayName)) score -= fmm.homeAdvantage * 0.5;
      }
    } catch {
      gaps.push("formation analysis failed");
    }
  } else {
    gaps.push("formation data missing");
  }

  if (!hasSignal) {
    return {
      score: 0.5,
      available: false,
      gap: `${gaps.join("; ")} — tactical factor excluded, weight redistributed`,
    };
  }
  return { score: clamp(score, 0, 1), gap: gaps.length ? gaps.join("; ") : undefined };
}

/** Factor 5 — Match importance (derby / title race / relegation / knockout). */
function scoreImportance(context: RankingContext | null, opts?: SelectOptions): FactorResult {
  const imp = context?.importance;
  if (imp) {
    let score = 0.5;
    if (imp.friendly) score = 0.3;
    if (imp.knockout) score = Math.max(score, 0.80);
    if (imp.derby) score = Math.max(score, 0.85);
    if (imp.titleRace) score = Math.max(score, 0.85);
    if (imp.relegation) score = Math.max(score, 0.80);
    return { score };
  }

  // Fallback: infer stakes from league-table position when flags are absent.
  const home = opts?.homeTable;
  const away = opts?.awayTable;
  if (home?.position && away?.position && home.leagueSize) {
    const sz = home.leagueSize;
    const top = (p: number) => p <= Math.max(2, Math.floor(sz * 0.1));
    const bottom = (p: number) => p >= sz - Math.max(1, Math.floor(sz * 0.1)) + 1;
    const titleRace = top(home.position) && top(away.position);
    const relegation = bottom(home.position) && bottom(away.position);
    if (titleRace) return { score: 0.85 };
    if (relegation) return { score: 0.80 };
    if (top(home.position) || top(away.position) || bottom(home.position) || bottom(away.position)) {
      return { score: 0.65 };
    }
    return { score: 0.5 };
  }

  return {
    score: 0.5,
    available: false,
    gap: "match importance context missing (no flags, no league table) — importance factor excluded, weight redistributed",
  };
}

/** Factor 8 — Zero bias (neutralise home/away favouritism). */
function scoreBias(
  m: Market, lam: LambdaSet, homeName: string, awayName: string, context: RankingContext | null,
): FactorResult {
  const neutral = context?.tactical?.neutralSite ?? false;
  const side = marketSide(m, homeName, awayName);
  // Total/neutral markets and neutral-venue fixtures carry no home/away exposure.
  if (side === "total" || neutral) return { score: 1.0 };

  const h = lam.homeGoals, a = lam.awayGoals;
  const sum = Math.max(0.5, h + a);
  const homeAdv = clamp((h - a) / sum, -1, 1);
  // A team-specific market aligned with the home/away asymmetry inherits venue
  // favouritism; discount it slightly so venue can't dominate the ranking.
  const exposure = side === "home" ? clamp(homeAdv, 0, 1) : clamp(-homeAdv, 0, 1);
  return { score: 1 - exposure * 0.5 }; // 0.5..1.0
}

function marketSpecificSide(m: Market, homeName: string, awayName: string): "home" | "away" | "total" {
  const text = `${m.name} ${m.selection}`;
  const hn = teamMentions(text, homeName);
  const an = teamMentions(text, awayName);
  if (hn && !an) return "home";
  if (an && !hn) return "away";
  return marketSide(m, homeName, awayName);
}

function startersOut(team: TeamInjuryContext | null | undefined): number | null {
  const value = team?.startersOut ?? team?.confirmedStartersOut ?? null;
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : null;
}

function hasKeyPlayerOut(team: TeamInjuryContext | null | undefined): boolean {
  return !!(
    team?.topScorerOut ||
    team?.mainPlaymakerOut ||
    team?.startingGkOut ||
    team?.keyPlayersOut
  );
}

function hasAnyInjuryData(team: TeamInjuryContext | null | undefined): boolean {
  if (!team || team.dataAvailable === false) return false;
  return team.fullSquadAvailable !== undefined ||
    startersOut(team) !== null ||
    team.topScorerOut !== undefined ||
    team.mainPlaymakerOut !== undefined ||
    team.startingGkOut !== undefined ||
    team.keyPlayersOut !== undefined ||
    (team.confirmedOut?.length ?? 0) > 0;
}

function scoreTeamInjuryImpact(team: TeamInjuryContext | null | undefined, label: string): FactorResult {
  if (!hasAnyInjuryData(team)) {
    return {
      score: 0.7,
      available: false,
      gap: `${label} injury data missing — injury factor excluded, weight redistributed`,
    };
  }

  if (hasKeyPlayerOut(team)) return { score: 0.0 };

  const out = startersOut(team) ?? 0;
  if (team?.fullSquadAvailable || out === 0) return { score: 1.0 };

  return { score: clamp(1 - out * 0.2, 0.4, 1) };
}

/** Injury/availability component for the player-vs-player factor. */
function scoreInjuryComponent(
  m: Market, homeName: string, awayName: string, context: RankingContext | null,
): FactorResult {
  const side = marketSpecificSide(m, homeName, awayName);
  const home = scoreTeamInjuryImpact(context?.injury?.home, "home");
  const away = scoreTeamInjuryImpact(context?.injury?.away, "away");

  if (side === "home") {
    // Side-specific market: only that side's availability matters.
    if (home.available === false) {
      return { ...home, gap: `home injury data missing` };
    }
    return { score: home.score };
  }
  if (side === "away") {
    if (away.available === false) {
      return { ...away, gap: `away injury data missing` };
    }
    return { score: away.score };
  }

  // Total/neutral market: real signal only while BOTH sides have real data.
  const gaps = [home.gap, away.gap].filter((g): g is string => !!g);
  if (home.available === false || away.available === false) {
    return {
      score: Math.min(home.score, away.score),
      available: false,
      gap: gaps.join("; ") || "injury data missing",
    };
  }
  return { score: Math.min(home.score, away.score), gap: gaps.length ? gaps.join("; ") : undefined };
}

/** Formation-mismatch duel component for the player-vs-player factor. */
function scoreFormationDuelComponent(
  m: Market, context: RankingContext | null,
): FactorResult {
  const tac = context?.tactical ?? null;
  if (!tac?.homeFormation || !tac?.awayFormation) {
    return { score: 0.5, available: false, gap: "formation data missing" };
  }
  let fmm: ReturnType<typeof analyseFormationMismatch>;
  try {
    fmm = analyseFormationMismatch(tac.homeFormation, tac.awayFormation);
  } catch {
    return { score: 0.5, available: false, gap: "formation analysis failed" };
  }

  const name = m.name;
  const over = isOverSelection(m);
  const under = isUnderSelection(m);
  // Map the duel multiplier onto the market family: >1 favours Overs, <1 Unders.
  let mult = 1.0;
  if (/Goals/.test(name)) mult = fmm.goalMultiplier;
  else if (/Corners/.test(name)) mult = fmm.cornerMultiplier;
  else if (/Cards/.test(name)) mult = fmm.cardMultiplier;
  else {
    // Result-type markets use the home-advantage edge of the duel.
    return { score: clamp(0.5 + fmm.homeAdvantage, 0, 1) };
  }
  if (over) return { score: clamp(0.5 + (mult - 1) * 2, 0, 1) };
  if (under) return { score: clamp(0.5 - (mult - 1) * 2, 0, 1) };
  return { score: 0.5 };
}

/**
 * Factor 6 — Player vs player forms: individual matchup availability and
 * edges. Blends the REAL injury/absence availability of the players involved
 * with the formation duel (attacking vs defensive matchup multipliers).
 */
function scorePlayerVsPlayerForms(
  m: Market, homeName: string, awayName: string, context: RankingContext | null,
): FactorResult {
  const components: number[] = [];
  const gaps: string[] = [];

  const injury = scoreInjuryComponent(m, homeName, awayName, context);
  if (injury.available !== false) components.push(injury.score);
  else if (injury.gap) gaps.push(injury.gap);

  const duel = scoreFormationDuelComponent(m, context);
  if (duel.available !== false) components.push(duel.score);
  else if (duel.gap) gaps.push(duel.gap);

  if (components.length === 0) {
    return {
      score: 0.5,
      available: false,
      gap: `${gaps.join("; ") || "no player-level data"} — player-vs-player factor excluded, weight redistributed`,
    };
  }
  const score = components.reduce((s, v) => s + v, 0) / components.length;
  return { score: clamp(score, 0, 1), gap: gaps.length ? gaps.join("; ") : undefined };
}


// ─── Classic 11-factor scorers (Rank A) ───────────────────────────────────────
// Each scorer returns {score, available, gap}. Unavailable factors are excluded
// and weight redistributed. No neutral 0.5 stand-ins.

function scoreCalibrationClassic(
  m: Market,
  effLam: LambdaSet,
  _homeName: string,
  _awayName: string,
  stats: CanonicalMatchStats | null | undefined,
): FactorResult {
  const totalGoals = effLam.homeGoals + effLam.awayGoals;
  const evenness = 1 - Math.min(1, Math.abs(effLam.homeGoals - effLam.awayGoals) / Math.max(0.5, totalGoals));
  const ctx: MatchVolatility = { totalGoals, evenness };
  let raw = marketReliability(m, ctx);
  // Under-4.5 penalty: Goals market, Under, line >=4.5, raw >0.93
  if (isUnderSelection(m)) {
    const line = lineOf(m);
    const isGoals = /Goals/.test(m.name) || /goals/i.test(m.family);
    if (line !== null && line >= 4.5 && isGoals && raw > 0.93) {
      raw = raw - (raw - 0.93) * 0.4;
    }
  }
  return { score: clamp(raw, 0, 1) };
}

function scorePoissonClassic(
  m: Market,
  effLam: LambdaSet,
  homeName: string,
  awayName: string,
): FactorResult {
  const lambda = lambdaFor(m, effLam, homeName, awayName);
  if (lambda === null) {
    return {
      score: 0.5,
      available: false,
      gap: "no direct λ→selection mapping — Poisson factor excluded, weight redistributed",
    };
  }
  const winProb = 1 - tailRisk(m, lambda);
  return { score: clamp(winProb, 0, 1) };
}

function scoreVolatilityClassic(
  m: Market,
  context: RankingContext | null,
): FactorResult {
  const vol = context?.marketVolatility ?? null;
  if (!vol || vol.dataAvailable === false) {
    return {
      score: 0.5,
      available: false,
      gap: "market volatility data missing — volatility factor excluded, weight redistributed",
    };
  }
  let movePct: number | null | undefined = null;
  const map = vol.marketMovePctLast6h ?? {};
  // Try direct id, then name, then lowercased variants
  if (map[m.id] != null) movePct = map[m.id];
  else if (map[m.name] != null) movePct = map[m.name];
  else {
    // case-insensitive search
    const lowerId = m.id.toLowerCase();
    const lowerName = m.name.toLowerCase();
    for (const [k, v] of Object.entries(map)) {
      if (k.toLowerCase() === lowerId || k.toLowerCase() === lowerName) {
        movePct = v as number;
        break;
      }
    }
  }
  if (movePct == null) movePct = vol.maxMovePctLast6h ?? null;
  if (movePct == null || !Number.isFinite(movePct)) {
    return {
      score: 0.5,
      available: false,
      gap: "six-hour odds move missing — volatility factor excluded, weight redistributed",
    };
  }
  const mv = Math.abs(movePct);
  let score: number;
  if (mv <= 5) score = 1.0;
  else if (mv >= 20) score = 0.0;
  else score = 1 - (mv - 5) / 15;
  return { score: clamp(score, 0, 1) };
}

function scoreLeagueDepthClassic(
  context: RankingContext | null,
): FactorResult {
  const slug = context?.leagueSlug ?? null;
  if (!slug) {
    return {
      score: 0.5,
      available: false,
      gap: "league slug missing — league depth factor excluded, weight redistributed",
    };
  }
  if (LEAGUE_ANCHORS[slug]) {
    return { score: 1.0 };
  }
  // Proxy or default anchors → 0.65 per spec (getAnchors always returns fallback)
  // If no dedicated entry, treat as proxy/default
  return { score: 0.65 };
}

function scoreMarketConfidenceClassic(
  m: Market,
  confidenceMap: Record<string, number> | undefined,
  context: RankingContext | null,
): FactorResult {
  if (confidenceMap && confidenceMap[m.id] !== undefined) {
    const v = confidenceMap[m.id];
    if (Number.isFinite(v)) {
      return { score: clamp(v, 0, 1) };
    }
  }
  const odds = context?.odds ?? null;
  if (!odds) {
    return {
      score: 0.5,
      available: false,
      gap: "bookmaker odds missing — market confidence factor excluded, weight redistributed",
    };
  }
  // Determine if odds matched the market type
  let matched = false;
  const name = m.name;
  if (isResultMarket(m)) {
    if (odds.homeML != null || odds.drawML != null || odds.awayML != null) matched = true;
  }
  if (/Goals O\/U/i.test(name) || /Total Goals/i.test(name)) {
    if ((odds as any).overUnder != null) matched = true;
  }
  // If odds exist at all, we have at least a mismatch signal
  const score = matched ? 0.8 : 0.55;
  return { score };
}

function scoreWeatherClassic(
  context: RankingContext | null,
): FactorResult {
  const w = context?.weather ?? null;
  if (!w || w.dataAvailable === false) {
    return {
      score: 0.5,
      available: false,
      gap: "weather/pitch data missing — weather factor excluded, weight redistributed",
    };
  }
  if (typeof w.score === 'number' && Number.isFinite(w.score)) {
    return { score: clamp(w.score, 0, 1) };
  }
  const rawText = `${w.condition ?? ''} ${w.pitch ?? ''}`.toLowerCase();
  if (!rawText.trim()) {
    return {
      score: 0.5,
      available: false,
      gap: "weather/pitch data missing — weather factor excluded, weight redistributed",
    };
  }
  if (rawText.includes('heavy rain') || rawText.includes('storm') || rawText.includes('snow') || rawText.includes('waterlogged')) {
    return { score: 0.2 };
  }
  if (rawText.includes('perfect')) {
    return { score: 1.0 };
  }
  if (rawText.includes('clear') || rawText.includes('dry')) {
    return { score: 0.8 };
  }
  if (rawText.includes('rain') || rawText.includes('wind')) {
    return { score: 0.5 };
  }
  return {
    score: 0.5,
    available: false,
    gap: `weather condition "${rawText.trim()}" unrecognized — weather factor excluded, weight redistributed`,
  };
}

// ─── Classic market score ────────────────────────────────────────────────────
export type ClassicFactorBreakdown = Record<ClassicFactorKey, number>;

export interface ClassicMarketScore {
  market:      Market;
  composite:   number;
  wrongProb:   number;
  marginUnits: number;
  verifiable:  boolean;
  breakdown:   ClassicFactorBreakdown;
  gaps:        string[];
  notes:       string;
  effectiveHitRate: number;
  excludedFactors: ClassicFactorKey[];
  appliedWeights: Partial<Record<ClassicFactorKey, number>>;
  statConfidence: number;
  statField:      StatKey | null;
  statFallback:   boolean;
  weightMultiplier: Partial<Record<ClassicFactorKey, number>>;
}

export function scoreMarketClassic(
  m:             Market,
  lam:           LambdaSet,
  homeName:      string,
  awayName:      string,
  confidenceMap?: Record<string, number>,
  opts?:         SelectOptions,
): ClassicMarketScore {
  const context = opts?.context ?? null;
  const stats   = opts?.stats ?? null;

  const effLam = effectiveLambdas(lam, stats);
  const statConfidence = statConfidenceFor(m, stats);
  const statField = statFieldFor(m);
  const statFallback = statFellBack(m, stats);

  const totalGoals = effLam.homeGoals + effLam.awayGoals;
  const evenness = 1 - Math.min(1, Math.abs(effLam.homeGoals - effLam.awayGoals) / Math.max(0.5, totalGoals));

  // 11-factor scorecard
  const calibration      = scoreCalibrationClassic(m, effLam, homeName, awayName, stats);
  const poisson          = scorePoissonClassic(m, effLam, homeName, awayName);
  const form             = scoreForm(m, homeName, awayName, context);
  const injury           = scoreInjuryComponent(m, homeName, awayName, context);
  const volatility       = scoreVolatilityClassic(m, context);
  const tactical         = scoreTactical(m, effLam, homeName, awayName, context);
  const importance       = scoreImportance(context, opts);
  const leagueDepth      = scoreLeagueDepthClassic(context);
  const marketConfidence = scoreMarketConfidenceClassic(m, confidenceMap, context);
  const zeroBias         = scoreBias(m, effLam, homeName, awayName, context);
  const weather          = scoreWeatherClassic(context);

  const factorResults: Record<ClassicFactorKey, FactorResult> = {
    calibration,
    poisson,
    form,
    injury,
    volatility,
    tactical,
    importance,
    leagueDepth,
    marketConfidence,
    zeroBias,
    weather,
  };

  const breakdown: ClassicFactorBreakdown = ALL_CLASSIC_KEYS.reduce((acc, k) => {
    acc[k] = factorResults[k].score;
    return acc;
  }, {} as ClassicFactorBreakdown);

  // Weight multiplier for Poisson (stat-confidence)
  const weightMultiplier: Partial<Record<ClassicFactorKey, number>> = {};
  for (const k of ALL_CLASSIC_KEYS) weightMultiplier[k] = 1;
  weightMultiplier['poisson'] = statConfidence; // 1.0 if real, 0.5 if fallback

  const excludedFactors = ALL_CLASSIC_KEYS.filter((k) => factorResults[k].available === false);
  const activeKeys = ALL_CLASSIC_KEYS.filter((k) => factorResults[k].available !== false);

  const activeWeightTotal = activeKeys.reduce((sum, k) => sum + RANKING_WEIGHTS_CLASSIC[k] * (weightMultiplier[k] ?? 1), 0) || RANKING_WEIGHTS_CLASSIC.calibration || 1;

  const weightedTotal = activeKeys.reduce(
    (sum, k) => sum + RANKING_WEIGHTS_CLASSIC[k] * (weightMultiplier[k] ?? 1) * breakdown[k],
    0,
  );
  const composite = weightedTotal / activeWeightTotal;

  const appliedWeights: Partial<Record<ClassicFactorKey, number>> = {};
  for (const k of activeKeys) {
    appliedWeights[k] = (RANKING_WEIGHTS_CLASSIC[k] * (weightMultiplier[k] ?? 1)) / activeWeightTotal;
  }

  // Effective hit rate for tiering & loss-prob tiebreak = calibration score
  const effectiveHitRate = calibration.score;
  const wrongProb = clamp(1 - effectiveHitRate, 0, 1);

  const lamVal = lambdaFor(m, effLam, homeName, awayName);
  const line = lineOf(m);
  const marginUnits = lamVal !== null && line !== null ? sigmaCushion(lamVal, line) : 0;

  const gaps = ALL_CLASSIC_KEYS.map((k) => factorResults[k].gap).filter((g): g is string => !!g);

  const notes =
    ALL_CLASSIC_KEYS.map((k) => `${FACTOR_LABELS_CLASSIC[k].split(' ').map((w) => w[0]).join('')}=${breakdown[k].toFixed(2)}`).join(' ') +
    ` → composite=${composite.toFixed(3)} loss=${(wrongProb * 100).toFixed(1)}% ` +
    `w[${activeKeys.map((k) => `${FACTOR_LABELS_CLASSIC[k]}=${((appliedWeights[k] ?? 0) * 100).toFixed(1)}%`).join(' ')}]` +
    (excludedFactors.length ? ` excluded[${excludedFactors.map((k) => FACTOR_LABELS_CLASSIC[k]).join(',')}]` : '') +
    (statField ? ` stat=${statField}@${(statConfidence * 100).toFixed(0)}%${statFallback ? '(fallback)' : ''}` : '') +
    (gaps.length ? ` [gaps: ${gaps.join('; ')}]` : '');

  return {
    market: m,
    composite: clamp(composite, 0, 1),
    wrongProb,
    marginUnits,
    verifiable: isVerifiable(m),
    breakdown,
    gaps,
    notes,
    effectiveHitRate,
    excludedFactors,
    appliedWeights,
    statConfidence,
    statField,
    statFallback,
    weightMultiplier,
  };
}

export function labelledFactorsClassic(s: ClassicMarketScore): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of ALL_CLASSIC_KEYS) {
    if (s.excludedFactors.includes(k)) continue;
    out[FACTOR_LABELS_CLASSIC[k]] = Math.round(s.breakdown[k] * 100) / 100;
  }
  return out;
}

export function computeMatchConfidenceClassic(
  picks: ClassicMarketScore[],
  opts?: SelectOptions,
  meta?: { backfillPicks?: number },
): MatchConfidence {
  const cfg = resolveConfidenceOptions(opts?.confidence);
  const pickCount = picks.length;
  const backfillPicks = meta?.backfillPicks ?? picks.filter((s) => s.effectiveHitRate < MIN_CALIBRATION_HIT_RATE).length;

  const avgCalibration = pickCount ? picks.reduce((sum, s) => sum + s.effectiveHitRate, 0) / pickCount : 0;

  const coveragePerPick = picks.map((s) => {
    const excludedMass = s.excludedFactors.reduce((sum, k) => sum + RANKING_WEIGHTS_CLASSIC[k] * (s.weightMultiplier[k] ?? 1), 0);
    // active mass / total mass (total is 1, but with multipliers)
    const activeMass = ALL_CLASSIC_KEYS.reduce((sum, k) => sum + RANKING_WEIGHTS_CLASSIC[k] * (s.weightMultiplier[k] ?? 1), 0) - excludedMass;
    const totalMass = ALL_CLASSIC_KEYS.reduce((sum, k) => sum + RANKING_WEIGHTS_CLASSIC[k] * (s.weightMultiplier[k] ?? 1), 0) || 1;
    return activeMass / totalMass;
  });
  const factorCoverage = coveragePerPick.length ? coveragePerPick.reduce((a, b) => a + b, 0) / coveragePerPick.length : 0;
  const avgFactorsAvailable = pickCount ? picks.reduce((sum, s) => sum + (ALL_CLASSIC_KEYS.length - s.excludedFactors.length), 0) / pickCount : 0;
  const missingUnion = new Set<ClassicFactorKey>();
  for (const s of picks) s.excludedFactors.forEach((k) => missingUnion.add(k));
  const missingFactorsClassic = ALL_CLASSIC_KEYS.filter((k) => missingUnion.has(k));

  const src = scoreSourceQuality(opts?.sourceQuality, backfillPicks, pickCount);

  const raw: Record<ConfidenceComponentKey, FactorResult> = {
    calibration:    { score: clamp(avgCalibration, 0, 1) },
    factorCoverage: { score: clamp(factorCoverage, 0, 1) },
    sourceQuality:  src.result,
  };

  const componentKeys = Object.keys(CONFIDENCE_WEIGHTS) as ConfidenceComponentKey[];
  const activeKeys = componentKeys.filter((k) => raw[k].available !== false);
  const activeWeight = activeKeys.reduce((sum, k) => sum + CONFIDENCE_WEIGHTS[k], 0) || CONFIDENCE_WEIGHTS.calibration;

  const blended = activeKeys.reduce((sum, k) => sum + (CONFIDENCE_WEIGHTS[k] / activeWeight) * raw[k].score, 0);

  const depthFactor = pickCount >= TARGET_PICK_COUNT ? 1 : 0.85 + 0.15 * (pickCount / TARGET_PICK_COUNT);
  const score = clamp(blended * depthFactor, 0, 1);

  const components = componentKeys.reduce((acc, k) => {
    acc[k] = {
      score:     clamp(raw[k].score, 0, 1),
      weight:    CONFIDENCE_WEIGHTS[k],
      applied:   raw[k].available === false ? 0 : CONFIDENCE_WEIGHTS[k] / activeWeight,
      available: raw[k].available !== false,
      detail:    "",
    };
    return acc;
  }, {} as Record<ConfidenceComponentKey, ConfidenceComponent>);

  components.calibration.detail = `mean calibration of ${pickCount} pick(s) = ${(avgCalibration * 100).toFixed(1)}%`;
  components.factorCoverage.detail =
    `${(factorCoverage * 100).toFixed(1)}% of ranking weight backed by real data ` +
    `(${avgFactorsAvailable.toFixed(1)}/${ALL_CLASSIC_KEYS.length} factors` +
    `${missingFactorsClassic.length ? `, missing: ${missingFactorsClassic.join(', ')}` : ''})`;
  components.sourceQuality.detail = src.result.available === false
    ? (src.result.gap ?? "source provenance unavailable — component excluded")
    : `${src.tier} tier (${src.sources.join(" + ") || "unknown"})` +
      (backfillPicks ? ` · ${backfillPicks}/${pickCount} picks below the 85% calibration reference` : "");

  const lowConfidence = cfg.enabled && score < cfg.threshold;
  const level: MatchConfidence["level"] =
    score < cfg.skipThreshold ? "VERY_LOW" : score < cfg.threshold ? "LOW" : "HIGH";

  const reasons: string[] = componentKeys.map(
    (k) => `${k}: ${(components[k].score * 100).toFixed(1)}% × ${(components[k].applied * 100).toFixed(0)}% — ${components[k].detail}`,
  );
  if (depthFactor < 1) {
    reasons.push(`pick depth: only ${pickCount}/${TARGET_PICK_COUNT} qualified verifiable picks — score × ${depthFactor.toFixed(3)}`);
  }
  if (!cfg.enabled) reasons.push("confidence gate disabled — score reported only, no action taken");

  return {
    score,
    scorePct: Math.round(score * 1000) / 10,
    level,
    lowConfidence,
    action: "full",
    picksReturned: pickCount,
    threshold:     cfg.threshold,
    skipThreshold: cfg.skipThreshold,
    policy:        cfg.policy,
    components,
    avgCalibration,
    avgFactorsAvailable,
    totalFactors: ALL_CLASSIC_KEYS.length,
    // Cast to FactorKey[] for compatibility — classic keys are reported as strings
    missingFactors: missingFactorsClassic as unknown as FactorKey[],
    sourceTier: src.tier,
    sources:    src.sources,
    backfillPicks,
    reasons,
    summary: "",
  };
}

// ─── Classic selection (Rank A) ──────────────────────────────────────────────
function hardSafetyRejectReasonClassic(
  s: ClassicMarketScore,
  context: RankingContext | null,
  homeName: string,
  awayName: string,
): string | null {
  if (injurySeverityBlocksMarket(s.market, context, homeName, awayName)) {
    return "team-specific market blocked by injury severity filter";
  }
  return null;
}

export function selectTopPicksClassic(
  markets:        Market[],
  lam:            LambdaSet,
  homeName:       string,
  awayName:       string,
  confidenceMap?: Record<string, number>,
  opts?:          SelectOptions,
): SelectionResult {

  const gapLog = new Set<string>();

  const scored = markets
    .filter((m) => !m.rejected)
    .map((m) => {
      const s = scoreMarketClassic(m, lam, homeName, awayName, confidenceMap, opts);
      s.gaps.forEach((g) => gapLog.add(g));
      return s;
    });

  // Chip-only families (Consecutive Goals) are scored exactly like every other
  // market — factor breakdown + composite attached for the dedicated UI chip —
  // then excluded from every ranked output array (top1/top3/top5/top10).
  for (const s of scored) {
    s.market.factors = labelledFactorsClassic(s);
    s.market.compositeScore = Math.round(s.composite * 100) / 100;
  }
  const rankable = scored.filter((s) => !isRankingExcluded(s.market));

  if (rankable.length === 0) {
    return EMPTY_SELECTION("No qualified markets to rank.", [...gapLog]);
  }

  const ranked = [...rankable].sort((a, b) => {
    const dc = b.composite - a.composite;
    if (Math.abs(dc) > 1e-6) return dc;
    const dw = a.wrongProb - b.wrongProb;
    if (Math.abs(dw) > 1e-6) return dw;
    const dm = b.marginUnits - a.marginUnits;
    if (Math.abs(dm) > 1e-6) return dm;
    return a.market.id.localeCompare(b.market.id);
  });

  const context = opts?.context ?? null;
  const hardQualified = ranked.filter((s) => {
    const reason = hardSafetyRejectReasonClassic(s, context, homeName, awayName);
    if (reason) {
      gapLog.add(`hard filter skipped ${s.market.id}: ${reason}`);
      return false;
    }
    return true;
  });
  if (hardQualified.length === 0) {
    return EMPTY_SELECTION("No market remains after hard safety filters (injury severity).", [...gapLog]);
  }

  const topNQualified = hardQualified.filter((s) => {
    const blocked = isBlockedTeamSpecificUnder35Goals(s.market, homeName, awayName);
    if (blocked) gapLog.add(`safety net skipped ${s.market.id}: non-giant team-specific Under 3.5 Goals`);
    return !blocked;
  });
  if (topNQualified.length === 0) {
    return EMPTY_SELECTION("No Top-N-eligible market remains after applying the team-goals safety net.", [...gapLog]);
  }

  const verifiableRanked = topNQualified.filter((s) => s.verifiable);
  if (verifiableRanked.length === 0) {
    return EMPTY_SELECTION("No verifiable market remains after scoring and hard safety filters — match skipped.", [...gapLog]);
  }

  // Hard Vault-integrity eligibility (fail-closed) before ordering. Only an
  // empty strict result may enter the explicitly provisional fallback.
  const filteredRanked = applyVaultIntegrityFeedFilter(verifiableRanked, lam, homeName, awayName, opts, gapLog);
  const vaultSelection = selectVaultIntegrityCandidates(
    verifiableRanked, filteredRanked, lam, homeName, awayName, opts, gapLog,
  );
  const rankedForSelection = vaultSelection.ranked;
  if (rankedForSelection.length === 0) {
    return EMPTY_SELECTION(
      vaultSelection.degraded
        ? VAULT_FALLBACK_EMPTY_REASON
        : "No market remains after Vault integrity gates — feed suppressed (fail-closed).",
      [...gapLog],
    );
  }

  // Top-10 = the ten highest model probabilities among eligible markets.
  // The section label ("TOP 10 HIGHEST HIT RATE MARKETS") is the contract:
  // hit rate (model probability) descending and nothing else — no
  // calibration floor, no trusted/backfill tier padding, no composite
  // ordering, no diversity dedupe. The gates above still define
  // eligibility; ordering is pure probability.
  const top10Scores = top10ByHitRate(rankedForSelection);
  const top10 = top10Scores.map((s) => s.market);

  const backfilledCount = top10Scores.filter((s) => s.effectiveHitRate < MIN_CALIBRATION_HIT_RATE).length;
  if (backfilledCount > 0) {
    gapLog.add(`${backfilledCount}/10 top-10 picks sit below the 85% calibration reference — reported to the confidence gate only; list membership is pure hit rate`);
  }

  const excludedUnion = new Set<ClassicFactorKey>();
  for (const s of top10Scores) s.excludedFactors.forEach((f) => excludedUnion.add(f));
  const lead = top10Scores[0];
  const weightLog: string[] = [];
  if (lead) {
    weightLog.push(
      `final weights: ${ALL_CLASSIC_KEYS.filter((k) => lead.appliedWeights[k] !== undefined).map((k) => `${k} ${((lead.appliedWeights[k] ?? 0) * 100).toFixed(1)}%`).join(', ')} (Σ = ${(ALL_CLASSIC_KEYS.reduce((sum, k) => sum + (lead.appliedWeights[k] ?? 0), 0) * 100).toFixed(0)}%)`,
    );
  }
  if (excludedUnion.size) {
    weightLog.push(`missing factors (weight redistributed): ${[...excludedUnion].join(', ')}`);
  }
  console.log(
    `[selector] ${homeName} vs ${awayName} — top10: ${top10.length}/10` +
    (backfilledCount ? ` (sub-85% calibration: ${backfilledCount})` : "") +
    (excludedUnion.size ? ` | missing: ${[...excludedUnion].join(',')}` : " | all factors available") +
    (lead ? ` | ${weightLog[0]}` : ""),
  );

  const cfg = resolveConfidenceOptions(opts?.confidence);
  const confidence = computeMatchConfidenceClassic(top10Scores, opts, { backfillPicks: backfilledCount });

  const shouldSkip = cfg.enabled && cfg.policy === "skip" && confidence.score < cfg.threshold;
  const belowSkipFloor = cfg.enabled && cfg.policy !== "flag" && confidence.score < cfg.skipThreshold;
  const shouldTrim = cfg.enabled && cfg.policy === "trim" && confidence.lowConfidence;

  let finalPicks = top10;
  if (shouldSkip || belowSkipFloor) {
    confidence.action = "skipped";
    confidence.picksReturned = 0;
    finalPicks = [];
  } else if (shouldTrim) {
    confidence.action = "reduced";
    finalPicks = top10.slice(0, cfg.lowConfidencePickCount);
    confidence.picksReturned = finalPicks.length;
  } else {
    confidence.action = "full";
    confidence.picksReturned = finalPicks.length;
  }

  confidence.summary =
    `confidence ${confidence.scorePct.toFixed(1)}% (${confidence.level}) ` +
    `vs threshold ${(confidence.threshold * 100).toFixed(0)}% → ` +
    (confidence.action === "skipped"
      ? "match SKIPPED (no picks returned)"
      : confidence.action === "reduced"
        ? `reduced to Top-${confidence.picksReturned}`
        : `full Top-${confidence.picksReturned}`);

  const confidenceLog = [
    confidence.summary,
    ...confidence.reasons.map((r) => `· ${r}`),
  ];

  console.log(
    `[selector][confidence] ${homeName} vs ${awayName} — score ${confidence.scorePct.toFixed(1)}% ` +
    `(${confidence.level}) | cal ${(confidence.components.calibration.score * 100).toFixed(1)}% ` +
    `| factors ${(confidence.components.factorCoverage.score * 100).toFixed(1)}% ` +
    `(${confidence.avgFactorsAvailable.toFixed(1)}/${confidence.totalFactors}) ` +
    `| source ${confidence.components.sourceQuality.available ? `${(confidence.components.sourceQuality.score * 100).toFixed(1)}% [${confidence.sourceTier}: ${confidence.sources.join("+") || "n/a"}]` : "unavailable (weight redistributed)"} ` +
    `| backfill ${confidence.backfillPicks}/${top10.length} ` +
    `| threshold ${(confidence.threshold * 100).toFixed(0)}% | policy ${confidence.policy} ` +
    `→ ${confidence.action.toUpperCase()} (${confidence.picksReturned} picks)`,
  );

  if (confidence.action === "skipped") {
    return {
      ...EMPTY_SELECTION(
        `Low confidence (${confidence.scorePct.toFixed(1)}% < ${(confidence.threshold * 100).toFixed(0)}%) — match skipped by the confidence gate.`,
        [...gapLog],
      ),
      rankingNotes: top10.map((m) => {
        const s = scored.find((x) => x.market.id === m.id);
        return s ? s.notes : `${m.name} · ${m.selection}`;
      }),
      weightLog,
      missingFactors: [...excludedUnion] as unknown as FactorKey[],
      confidence,
      confidenceLog,
    };
  }

  // Strict hit-rate order is the contract — no post-ranking reordering.
  const orderedPicks = vaultSelection.degraded
    ? markProvisionalPicks(finalPicks, (market) => vaultIntegrityFallbackReason(market, lam, homeName, awayName, opts))
    : finalPicks;

  for (const m of orderedPicks) {
    const s = scored.find((x) => x.market.id === m.id);
    if (!s) continue;
    m.factors = labelledFactorsClassic(s);
    m.compositeScore = Math.round(s.composite * 100) / 100;
  }

  {
    const top1 = orderedPicks[0];
    console.log("[Ranking] Mode A Top 1:", top1?.name, "score:", top1?.compositeScore);
  }

  return {
    top1:  orderedPicks.slice(0, 1),
    top3:  orderedPicks.slice(0, 3),
    top5:  orderedPicks.slice(0, 5),
    top10: orderedPicks,
    gaps:         [...gapLog],
    rankingNotes: orderedPicks.map((m) => {
      const s = scored.find((x) => x.market.id === m.id);
      return s ? s.notes : `${m.name} · ${m.selection}`;
    }),
    weightLog,
    missingFactors: [...excludedUnion] as unknown as FactorKey[],
    confidence,
    confidenceLog,
  };
}

// Alias required by task: rankClassic
export const rankClassic = selectTopPicksClassic;


// ─── Market score ─────────────────────────────────────────────────────────────

/** Per-factor sub-scores for a market (all 0..1), keyed by FactorKey. */
export type FactorBreakdown = Record<FactorKey, number>;


/** Full multi-factor score for a single market. */
export interface MarketScore {
  market:      Market;
  composite:   number;   // 0..1 weighted sum of the AVAILABLE factors
  wrongProb:   number;   // consensus loss probability (1 - hitRate) for tiebreaks
  marginUnits: number;   // σ-cushion vs the line (λ markets only)
  verifiable:  boolean;
  breakdown:   FactorBreakdown;
  gaps:        string[];
  notes:       string;
  /** Effective (calibrated) hit rate used for tiering and loss-probability. */
  effectiveHitRate: number;
  /** Factors whose data was unavailable — excluded from this market's composite. */
  excludedFactors: FactorKey[];
  /**
   * Final (redistributed) factor weights applied to this market, as fractions
   * of the active weight mass (Σ = 1). E.g. after excluding form + pvp-forms,
   * poisson = 0.08/0.92 = 0.087.
   */
  appliedWeights: Partial<Record<FactorKey, number>>;
  /**
   * Stat-confidence of the market's backing stat (Part 3): 1.0 when the stat
   * is real for both teams, 0.5 when it fell back to the historical league
   * average. Gates the conditional-λ factor.
   */
  statConfidence: number;
  /** The TeamStats field that backs this market (null for non-stat markets). */
  statField:      StatKey | null;
  /** True when the λ used the historical-average fallback (stat was null). */
  statFallback:   boolean;
}

/**
 * Score a single market across all twelve factors. Every factor is computed
 * from REAL data; unavailable factors are excluded and their weight is
 * redistributed proportionally across the remaining factors.
 *
 * `confidenceMap` is accepted for API compatibility with older callers and is
 * no longer part of the composite (market liquidity is outside the balanced
 * 12-factor profile).
 */
export function scoreMarket(
  m:             Market,
  lam:           LambdaSet,
  homeName:      string,
  awayName:      string,
  confidenceMap?: Record<string, number>,
  opts?:         SelectOptions,
): MarketScore {
  void confidenceMap; // kept for backward compatibility — see doc comment
  const context = opts?.context ?? null;
  const stats   = opts?.stats ?? null;

  // Ground λ in real canonical stats (Part 3), and compute the market's
  // stat-confidence (1.0 = real stat for both teams, 0.5 = fallback).
  const effLam = effectiveLambdas(lam, stats);
  const statConfidence = statConfidenceFor(m, stats);
  const statField = statFieldFor(m);
  const statFallback = statFellBack(m, stats);

  const totalGoals = effLam.homeGoals + effLam.awayGoals;
  const evenness = 1 - Math.min(1, Math.abs(effLam.homeGoals - effLam.awayGoals) / Math.max(0.5, totalGoals));
  const ctx: MatchVolatility = { totalGoals, evenness };

  // Under 4.5 probability calibration: markets with a raw hit rate above 0.93
  // are ranked with the penalised hit rate (adjusted = raw − (raw − 0.93) × 0.4)
  // in the Stats factor and the loss-probability tiebreak.
  const hitRateCal = calibratedUnder45HitRate(m);
  if (hitRateCal.adjusted) {
    console.log(
      `[Selector] Calibrated Under 4.5 from ${m.hitRate.toFixed(2)} to ${hitRateCal.effective.toFixed(2)} for ${homeName} vs ${awayName}.`,
    );
  }

  // ── The balanced 12-factor scorecard (all real data, no stand-ins) ────────
  const deepStatisticalAnalysis   = scoreDeepStatisticalAnalysis(m, stats, homeName, awayName);
  const allDataMesh               = scoreAllDataMesh(context, stats, opts);
  const statsFactor               = scoreStats(m, ctx, hitRateCal.effective, stats, homeName, awayName);
  const tacticalAnalysis          = scoreTactical(m, effLam, homeName, awayName, context);
  const matchImportance           = scoreImportance(context, opts);
  const playerVsPlayerForms       = scorePlayerVsPlayerForms(m, homeName, awayName, context);
  const deepStatisticalVector     = scoreDeepStatisticalVector(stats);
  const zeroBias                  = scoreBias(m, effLam, homeName, awayName, context);
  const form                      = scoreForm(m, homeName, awayName, context);
  const conditionalLambda         = scoreConditionalLambda(m, effLam, stats, homeName, awayName);
  const poisson                   = scorePoisson(m, effLam, homeName, awayName);
  const statisticsAllStatesFilled = scoreStatisticsAllStatesFilled(stats);

  const factorResults: Record<FactorKey, FactorResult> = {
    deepStatisticalAnalysis,
    allDataMesh,
    stats: statsFactor,
    tacticalAnalysis,
    matchImportance,
    playerVsPlayerForms,
    deepStatisticalVector,
    zeroBias,
    form,
    conditionalLambda,
    poisson,
    statisticsAllStatesFilled,
  };

  const breakdown: FactorBreakdown = ALL_FACTOR_KEYS.reduce((acc, k) => {
    acc[k] = factorResults[k].score;
    return acc;
  }, {} as FactorBreakdown);

  // ── Dynamic weight redistribution (data-gap contract) ─────────────────────
  // Factors whose data is unavailable are EXCLUDED entirely — never replaced
  // with a neutral stand-in — and the remaining factors' weights are scaled
  // proportionally so they sum to exactly 100%.
  const excludedFactors = ALL_FACTOR_KEYS.filter((k) => factorResults[k].available === false);
  const activeKeys = ALL_FACTOR_KEYS.filter((k) => factorResults[k].available !== false);

  // The Stats factor is always data-backed (calibration component), so the
  // active weight mass can never collapse to zero.
  const activeWeightTotal = activeKeys.reduce((sum, k) => sum + RANKING_WEIGHTS[k], 0)
    || RANKING_WEIGHTS.stats
    || 1;

  const weightedTotal = activeKeys.reduce(
    (sum, k) => sum + RANKING_WEIGHTS[k] * breakdown[k],
    0,
  );
  const composite = weightedTotal / activeWeightTotal;

  const appliedWeights: Partial<Record<FactorKey, number>> = {};
  for (const k of activeKeys) {
    appliedWeights[k] = RANKING_WEIGHTS[k] / activeWeightTotal;
  }

  // Consensus loss probability for tiebreaks (1 − effective hit rate). For
  // Under 4.5 markets the CALIBRATED hit rate is used, so the re-rank is
  // driven by the adjusted probability rather than the raw one.
  const wrongProb = clamp(1 - hitRateCal.effective, 0, 1);

  // σ-cushion for λ markets (third tiebreak).
  const lamVal = lambdaFor(m, effLam, homeName, awayName);
  const line = lineOf(m);
  const marginUnits = lamVal !== null && line !== null
    ? sigmaCushion(lamVal, line)
    : 0;

  const gaps = ALL_FACTOR_KEYS
    .map((k) => factorResults[k].gap)
    .filter((g): g is string => !!g);

  const notes =
    ALL_FACTOR_KEYS
      .map((k) => `${FACTOR_LABELS[k].split(" ").map((w) => w[0]).join("")}=${breakdown[k].toFixed(2)}`)
      .join(" ") +
    ` → composite=${composite.toFixed(3)} loss=${(wrongProb * 100).toFixed(1)}% ` +
    `w[${activeKeys.map((k) => `${FACTOR_LABELS[k]}=${((appliedWeights[k] ?? 0) * 100).toFixed(1)}%`).join(" ")}]` +
    (excludedFactors.length ? ` excluded[${excludedFactors.map((k) => FACTOR_LABELS[k]).join(",")}]` : "") +
    (statField ? ` stat=${statField}@${(statConfidence * 100).toFixed(0)}%${statFallback ? "(fallback)" : ""}` : "") +
    (gaps.length ? ` [gaps: ${gaps.join("; ")}]` : "");

  return {
    market: m,
    composite: clamp(composite, 0, 1),
    wrongProb,
    marginUnits,
    verifiable: isVerifiable(m),
    breakdown,
    gaps,
    notes,
    effectiveHitRate: hitRateCal.effective,
    excludedFactors,
    appliedWeights,
    statConfidence,
    statField,
    statFallback,
  };
}

/**
 * The API-facing factor breakdown for a market: AVAILABLE factors only, keyed
 * by their human-readable label (the exact key format of the `factors` field
 * in the API response). Excluded factors are omitted — they have no real
 * score, and no simulated stand-in is ever emitted.
 */
export function labelledFactors(s: MarketScore): Record<string, number> {
  const out: Record<string, number> = {};
  for (const k of ALL_FACTOR_KEYS) {
    if (s.excludedFactors.includes(k)) continue;
    out[FACTOR_LABELS[k]] = Math.round(s.breakdown[k] * 100) / 100;
  }
  return out;
}

// ─── Key deduplication ────────────────────────────────────────────────────────

// "Total Offsides O/U 7.5" → "Total Offsides"  (one line per underlying stat)
function statKey(m: Market): string {
  return m.name.replace(/\s*O\/U\s*[\d.]+\s*/, "").trim();
}

/**
 * The Top-10 by model probability — the single ordering rule for the section
 * labelled "TOP 10 HIGHEST HIT RATE MARKETS" (ranking modes A–D).
 *
 * Ranks the eligible pool by hit rate (model probability) descending with a
 * deterministic id tiebreak and returns the first ten. No calibration floor,
 * no trusted/backfill tier padding, no composite/value keys, no diversity
 * dedupe: #1 is the pool's highest-probability market and every slot below
 * it is strictly lower.
 */
function top10ByHitRate<T extends { market: Market }>(pool: T[]): T[] {
  return [...pool]
    .sort((a, b) => {
      const dh = b.market.hitRate - a.market.hitRate;
      if (Math.abs(dh) > 1e-9) return dh;
      return a.market.id.localeCompare(b.market.id);
    })
    .slice(0, 10);
}

/**
 * Hard Vault-integrity eligibility filter for the served A–D feed: drops any
 * candidate below `vaultFeedMinGates()` (default all 4 gates) BEFORE the
 * Step-6 `top10ByHitRate` ordering, so ordering stays pure probability among
 * integrity-validated picks only. The strict filter remains fail-closed: its
 * caller must handle an empty result explicitly. A–D may then use the separate,
 * explicitly marked statistical fallback; Rank E must evaluate its unanimity
 * gate against these same filtered A–D results, not a bypassed probe.
 * Response-level withholding remains a separate boundary.
 */
function applyVaultIntegrityFeedFilter<T extends { market: Market }>(
  pool: T[],
  lam: LambdaSet,
  homeName: string,
  awayName: string,
  opts: SelectOptions | undefined,
  gapLog: Set<string>,
): T[] {
  if (opts?.bypassVaultIntegrityFilter) return pool;
  const minGates = vaultFeedMinGates();
  if (minGates <= 0) return pool;
  const filtered = pool.filter((s) => {
    const status = vaultIntegrityStatus(s.market, {
      lam,
      stats: opts?.stats ?? null,
      homeName,
      awayName,
      context: opts?.context ?? null,
    });
    if (status.passedGates >= minGates) return true;
    gapLog.add(
      `vault integrity filter skipped ${s.market.id}: ${status.passedGates}/${status.totalGates} integrity gates passed (minimum ${minGates}; failed: ${status.failed.join("; ")})`,
    );
    return false;
  });
  const inputIds = pool.map((s) => s.market.id);
  const outputIds = filtered.map((s) => s.market.id);
  recordDiagnosticObservation("selector.integrity", {
    inputCount: inputIds.length,
    outputCount: outputIds.length,
    inputIds,
    outputIds,
    filteredIds: inputIds.filter((id) => !outputIds.includes(id)),
    minGates,
  });
  return filtered;
}

interface VaultCandidateSelection<T> {
  ranked: T[];
  /** True when the zero-candidate fallback path was selected. */
  degraded: boolean;
}

/**
 * Reuse the already scored, safety-checked statistical pool only when the
 * active Vault filter produced no candidates. This is deliberately not a
 * second integrity bypass: the strict filter has already run and its failure
 * is retained in the per-pick degradation reason.
 */
function selectVaultIntegrityCandidates<T extends { market: Market }>(
  statisticalRanked: T[],
  integrityRanked: T[],
  lam: LambdaSet,
  homeName: string,
  awayName: string,
  opts: SelectOptions | undefined,
  gapLog: Set<string>,
): VaultCandidateSelection<T> {
  const filterActive = !opts?.bypassVaultIntegrityFilter && vaultFeedMinGates() > 0;
  if (
    integrityRanked.length > 0 ||
    !filterActive ||
    opts?.allowVaultIntegrityFallback === false
  ) {
    return { ranked: integrityRanked, degraded: false };
  }

  // Rank E's shared backfill floor remains a lower bound for the provisional
  // pool. The incoming A–D pool has already passed injury, safety-net and
  // verifiability checks; no new market probabilities are synthesized here.
  const fallbackRanked = statisticalRanked.filter((candidate) => {
    const hitRate = candidate.market.hitRate;
    return Number.isFinite(hitRate) && hitRate >= MIN_BACKFILL_CALIBRATION_HIT_RATE && hitRate <= 1;
  });
  if (fallbackRanked.length === 0) return { ranked: [], degraded: true };

  gapLog.add(
    `Vault integrity returned zero candidates; using ${fallbackRanked.length} existing statistical/calibration candidate(s) as PROVISIONAL fallback`,
  );
  return { ranked: fallbackRanked, degraded: true };
}

function vaultIntegrityFallbackReason(
  market: Market,
  lam: LambdaSet,
  homeName: string,
  awayName: string,
  opts: SelectOptions | undefined,
): string {
  const status = vaultIntegrityStatus(market, {
    lam,
    stats: opts?.stats ?? null,
    homeName,
    awayName,
    context: opts?.context ?? null,
  });
  const failedEvidence = status.failed.length > 0
    ? status.failed.join("; ")
    : "the strict integrity evidence did not qualify this market";
  return `PROVISIONAL statistical/calibration fallback: the strict Vault integrity filter returned zero candidates; this pick passed ${status.passedGates}/${status.totalGates} gates. Missing/failed evidence: ${failedEvidence}. Existing model scores were reused; this is not Vault-qualified.`;
}

function markProvisionalPicks(
  markets: Market[],
  reasonFor: (market: Market) => string,
): Market[] {
  return markets.map((market) => ({
    ...market,
    status: "PROVISIONAL",
    degraded: true,
    degradationReason: reasonFor(market),
  }));
}

const VAULT_FALLBACK_EMPTY_REASON =
  "No market remains after Vault integrity gates and no statistical/calibration candidate passed the fallback calibration floor.";

// ─── Match-level confidence gate ──────────────────────────────────────────────
//
// Ranking answers "which markets are best for THIS match?". The confidence gate
// answers the separate question "should we bet this match at all?" — the driver
// of hit-rate consistency, since a Top-10 built from thin data on a weak feed is
// structurally less reliable than the same Top-10 built from a complete ESPN
// payload, even when both look similar after ranking.
//
// The score is a weighted blend of three REAL, already-computed signals:
//
//   1. Calibration / hit rate of the Top-10 ......... 50%
//      Mean empirical reliability (calibration factor) of the picks that are
//      actually being returned. Higher = the pick set leans on market types
//      that historically settle as predicted.
//
//   2. Factor coverage ............................... 30%
//      Share of the ranking weight mass that had REAL data behind it. Every
//      excluded factor (missing form, injuries, odds movement, weather …)
//      means the composite was decided by fewer independent signals, so the
//      ranking itself is less trustworthy.
//
//   3. Source priority / provenance .................. 20%
//      Which feeds supplied the data: ESPN / SportScore / StatsBomb = high,
//      official league APIs = medium, free aggregators = low. Additionally
//      discounted by the share of Top-10 slots that had to be filled from the
//      calibration BACKFILL tier (0.55–0.85) instead of the trusted ≥85% tier.
//
// Same data-gap contract as the ranking: if no source provenance is supplied at
// all, the source component is EXCLUDED and its 20% is redistributed across the
// remaining two — never replaced with a neutral stand-in.
//
// A final depth factor discounts matches that could not even produce a full
// Top-10 of qualified, verifiable picks.

/** Component weights of the match confidence score (Σ = 1). */
export const CONFIDENCE_WEIGHTS = {
  calibration:    0.50,
  factorCoverage: 0.30,
  sourceQuality:  0.20,
} as const;

export type ConfidenceComponentKey = keyof typeof CONFIDENCE_WEIGHTS;

/** Below this score a match is flagged "low confidence". */
export const DEFAULT_CONFIDENCE_THRESHOLD = 0.75;
/** Below this score a match is not worth betting at all. */
export const DEFAULT_CONFIDENCE_SKIP_THRESHOLD = 0.50;
/** Picks returned by a trimmed low-confidence match. */
export const DEFAULT_LOW_CONFIDENCE_PICK_COUNT = 3;
/** Full-strength pick count (a short Top-N is itself a confidence signal). */
const TARGET_PICK_COUNT = 10;
/** Max discount applied to the source component by backfill-tier usage. */
const BACKFILL_SOURCE_PENALTY = 0.35;

/** Source provenance tiers → confidence contribution. */
export type SourceTier = "high" | "medium" | "low" | "unknown";

const SOURCE_TIER_SCORE: Record<SourceTier, number> = {
  high:    1.00,
  medium:  0.80,
  low:     0.55,
  unknown: 0.50,
};

/** Priority feeds — real, first-party or high-trust providers. */
const HIGH_TIER_SOURCES = new Set([
  "espn", "sportscore", "statsbomb", "opta",
]);
/** Official league APIs and reference data providers. */
const MEDIUM_TIER_SOURCES = new Set([
  "openligadb", "premierleagueofficial", "laligaofficial", "serieaofficial",
  "footballdata", "fbref", "whoscored",
]);
/** Free-tier / community aggregators used to backfill missing fields. */
const LOW_TIER_SOURCES = new Set([
  "thesportsdb", "apifootball", "footystats", "backfill", "fallback", "cache",
]);

const normalizeSourceName = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Tier of a single named source (unknown when the name is not registered). */
export function sourceTierOf(source: string | null | undefined): SourceTier {
  if (!source) return "unknown";
  const key = normalizeSourceName(source);
  if (!key) return "unknown";
  if (HIGH_TIER_SOURCES.has(key)) return "high";
  if (MEDIUM_TIER_SOURCES.has(key)) return "medium";
  if (LOW_TIER_SOURCES.has(key)) return "low";
  return "unknown";
}

/** One scored component of the confidence blend. */
export interface ConfidenceComponent {
  /** 0..1 raw component score. */
  score:     number;
  /** Nominal weight from CONFIDENCE_WEIGHTS. */
  weight:    number;
  /** Weight actually applied after redistribution (0 when unavailable). */
  applied:   number;
  /** false → data unavailable, component excluded and weight redistributed. */
  available: boolean;
  /** Human-readable explanation for the monitoring log / UI. */
  detail:    string;
}

/** Match-level confidence verdict attached to every selection. */
export interface MatchConfidence {
  /** 0..1 blended confidence score. */
  score:          number;
  /** Same score as a rounded 0..100 percentage (UI-friendly). */
  scorePct:       number;
  /** HIGH ≥ threshold · LOW ≥ skip floor · VERY_LOW below the skip floor. */
  level:          "HIGH" | "LOW" | "VERY_LOW";
  /** True when the score is below the configured threshold. */
  lowConfidence:  boolean;
  /** What the gate did: full Top-10, reduced pick set, or skipped match. */
  action:         "full" | "reduced" | "skipped";
  /** Number of picks actually returned after the gate. */
  picksReturned:  number;
  threshold:      number;
  skipThreshold:  number;
  policy:         ConfidencePolicy;
  components:     Record<ConfidenceComponentKey, ConfidenceComponent>;
  /** Mean calibration / historical hit rate of the returned picks (0..1). */
  avgCalibration: number;
  /** Mean number of ranking factors that had real data (of 11). */
  avgFactorsAvailable: number;
  totalFactors:   number;
  /** Factors missing across the pick set (weight was redistributed). */
  missingFactors: FactorKey[];
  /** Provenance summary. */
  sourceTier:     SourceTier;
  sources:        string[];
  /** Top-N picks below the 85% calibration reference (confidence input only —
   *  list membership is pure hit rate). */
  backfillPicks:  number;
  /** Bullet reasons behind the score (logged + surfaced to the UI). */
  reasons:        string[];
  /** One-line summary for logs and UI badges. */
  summary:        string;
}

const TOTAL_RANKING_WEIGHT = ALL_FACTOR_KEYS.reduce((sum, k) => sum + RANKING_WEIGHTS[k], 0);

/** Resolve the gate configuration, applying defaults. */
function resolveConfidenceOptions(opts?: ConfidenceOptions): Required<ConfidenceOptions> {
  const threshold = clamp(opts?.threshold ?? DEFAULT_CONFIDENCE_THRESHOLD, 0, 1);
  const skipThreshold = clamp(opts?.skipThreshold ?? DEFAULT_CONFIDENCE_SKIP_THRESHOLD, 0, threshold);
  return {
    threshold,
    skipThreshold,
    // Default "flag" keeps every existing caller's pick count unchanged; the
    // oracle pipeline opts into "trim"/"skip" explicitly.
    policy:                 opts?.policy ?? "flag",
    lowConfidencePickCount: Math.max(1, Math.round(opts?.lowConfidencePickCount ?? DEFAULT_LOW_CONFIDENCE_PICK_COUNT)),
    enabled:                opts?.enabled ?? true,
  };
}

/** Source-priority component (20%) — provenance tier + field + backfill share. */
function scoreSourceQuality(
  source: SourceQualityContext | null | undefined,
  backfillPicks: number,
  pickCount: number,
): { result: FactorResult; tier: SourceTier; sources: string[] } {
  const named = [
    ...(source?.primarySource ? [source.primarySource] : []),
    ...(source?.contributingSources ?? []),
  ].filter((s): s is string => !!s && !!s.trim());
  const unique = [...new Set(named)];

  const backfillShare = pickCount > 0 ? clamp(backfillPicks / pickCount, 0, 1) : 0;
  const backfillFactor = 1 - BACKFILL_SOURCE_PENALTY * backfillShare;

  // Explicit override wins (callers that compute provenance themselves).
  if (typeof source?.score === "number" && Number.isFinite(source.score)) {
    const base = clamp(source.score, 0, 1);
    return {
      result: {
        score: clamp(base * backfillFactor, 0, 1),
        gap: backfillShare > 0 ? `source score ${base.toFixed(2)} discounted by backfill share ${(backfillShare * 100).toFixed(0)}%` : undefined,
      },
      tier: base >= 0.95 ? "high" : base >= 0.75 ? "medium" : "low",
      sources: unique,
    };
  }

  if (!unique.length) {
    return {
      result: {
        score: SOURCE_TIER_SCORE.unknown,
        available: false,
        gap: "no source provenance supplied — source component excluded, weight redistributed",
      },
      tier: "unknown",
      sources: [],
    };
  }

  const tiers = unique.map(sourceTierOf);
  const tierMean = tiers.reduce((sum, t) => sum + SOURCE_TIER_SCORE[t], 0) / tiers.length;
  const primaryTier = sourceTierOf(source?.primarySource) !== "unknown"
    ? sourceTierOf(source?.primarySource)
    : tiers[0];

  // Field coverage (how much of the enrichment contract the feeds actually
  // filled) refines the tier score when the caller provides it.
  const coverage = typeof source?.fieldCoverage === "number" && Number.isFinite(source.fieldCoverage)
    ? clamp(source.fieldCoverage, 0, 1)
    : null;
  const base = coverage === null ? tierMean : tierMean * 0.75 + coverage * 0.25;

  return {
    result: { score: clamp(base * backfillFactor, 0, 1) },
    tier: primaryTier,
    sources: unique,
  };
}

/**
 * Compute the match-level confidence verdict for a ranked pick set.
 *
 * Exported so the oracle (and tests / monitoring jobs) can score a selection
 * without re-running the selector.
 */
export function computeMatchConfidence(
  picks: MarketScore[],
  opts?: SelectOptions,
  meta?: { backfillPicks?: number },
): MatchConfidence {
  const cfg = resolveConfidenceOptions(opts?.confidence);
  const pickCount = picks.length;
  const backfillPicks = meta?.backfillPicks
    ?? picks.filter((s) => s.effectiveHitRate < MIN_CALIBRATION_HIT_RATE).length;

  // ── Component 1: calibration / historical hit rate of the Top-10 ──────────
  const avgCalibration = pickCount
    ? picks.reduce((sum, s) => sum + s.effectiveHitRate, 0) / pickCount
    : 0;

  // ── Component 2: factor coverage (share of real ranking weight mass) ──────
  const coveragePerPick = picks.map((s) => {
    const excludedMass = s.excludedFactors.reduce((sum, k) => sum + RANKING_WEIGHTS[k], 0);
    return (TOTAL_RANKING_WEIGHT - excludedMass) / TOTAL_RANKING_WEIGHT;
  });
  const factorCoverage = coveragePerPick.length
    ? coveragePerPick.reduce((a, b) => a + b, 0) / coveragePerPick.length
    : 0;
  const avgFactorsAvailable = pickCount
    ? picks.reduce((sum, s) => sum + (ALL_FACTOR_KEYS.length - s.excludedFactors.length), 0) / pickCount
    : 0;
  const missingUnion = new Set<FactorKey>();
  for (const s of picks) s.excludedFactors.forEach((k) => missingUnion.add(k));
  const missingFactors = ALL_FACTOR_KEYS.filter((k) => missingUnion.has(k));

  // ── Component 3: source priority / provenance ─────────────────────────────
  const src = scoreSourceQuality(opts?.sourceQuality, backfillPicks, pickCount);

  const raw: Record<ConfidenceComponentKey, FactorResult> = {
    calibration:    { score: clamp(avgCalibration, 0, 1) },
    factorCoverage: { score: clamp(factorCoverage, 0, 1) },
    sourceQuality:  src.result,
  };

  // Dynamic weight redistribution — identical contract to the ranking factors.
  const componentKeys = Object.keys(CONFIDENCE_WEIGHTS) as ConfidenceComponentKey[];
  const activeKeys = componentKeys.filter((k) => raw[k].available !== false);
  const activeWeight = activeKeys.reduce((sum, k) => sum + CONFIDENCE_WEIGHTS[k], 0)
    || CONFIDENCE_WEIGHTS.calibration;

  const blended = activeKeys.reduce(
    (sum, k) => sum + (CONFIDENCE_WEIGHTS[k] / activeWeight) * raw[k].score,
    0,
  );

  // Depth discount — a match that cannot fill a full Top-10 of qualified,
  // verifiable picks is inherently thinner evidence.
  const depthFactor = pickCount >= TARGET_PICK_COUNT
    ? 1
    : 0.85 + 0.15 * (pickCount / TARGET_PICK_COUNT);
  const score = clamp(blended * depthFactor, 0, 1);

  const components = componentKeys.reduce((acc, k) => {
    acc[k] = {
      score:     clamp(raw[k].score, 0, 1),
      weight:    CONFIDENCE_WEIGHTS[k],
      applied:   raw[k].available === false ? 0 : CONFIDENCE_WEIGHTS[k] / activeWeight,
      available: raw[k].available !== false,
      detail:    "",
    };
    return acc;
  }, {} as Record<ConfidenceComponentKey, ConfidenceComponent>);

  components.calibration.detail =
    `mean calibration of ${pickCount} pick(s) = ${(avgCalibration * 100).toFixed(1)}%`;
  components.factorCoverage.detail =
    `${(factorCoverage * 100).toFixed(1)}% of ranking weight backed by real data ` +
    `(${avgFactorsAvailable.toFixed(1)}/${ALL_FACTOR_KEYS.length} factors` +
    `${missingFactors.length ? `, missing: ${missingFactors.join(", ")}` : ""})`;
  components.sourceQuality.detail = src.result.available === false
    ? (src.result.gap ?? "source provenance unavailable — component excluded")
    : `${src.tier} tier (${src.sources.join(" + ") || "unknown"})` +
      (backfillPicks ? ` · ${backfillPicks}/${pickCount} picks below the 85% calibration reference` : "");

  const lowConfidence = cfg.enabled && score < cfg.threshold;
  const level: MatchConfidence["level"] =
    score < cfg.skipThreshold ? "VERY_LOW" : score < cfg.threshold ? "LOW" : "HIGH";

  const reasons: string[] = componentKeys.map(
    (k) => `${k}: ${(components[k].score * 100).toFixed(1)}% × ${(components[k].applied * 100).toFixed(0)}% — ${components[k].detail}`,
  );
  if (depthFactor < 1) {
    reasons.push(`pick depth: only ${pickCount}/${TARGET_PICK_COUNT} qualified verifiable picks — score × ${depthFactor.toFixed(3)}`);
  }
  if (!cfg.enabled) reasons.push("confidence gate disabled — score reported only, no action taken");

  return {
    score,
    scorePct: Math.round(score * 1000) / 10,
    level,
    lowConfidence,
    action: "full",           // finalised by the gate in selectTopPicks()
    picksReturned: pickCount, // finalised by the gate in selectTopPicks()
    threshold:     cfg.threshold,
    skipThreshold: cfg.skipThreshold,
    policy:        cfg.policy,
    components,
    avgCalibration,
    avgFactorsAvailable,
    totalFactors: ALL_FACTOR_KEYS.length,
    missingFactors,
    sourceTier: src.tier,
    sources:    src.sources,
    backfillPicks,
    reasons,
    summary: "",              // finalised by the gate in selectTopPicks()
  };
}

// ─── Selection result ─────────────────────────────────────────────────────────

export interface SelectionResult {
  top1:     Market[];
  top3:     Market[];
  top5:     Market[];
  top10:    Market[];
  /**
   * SAFEST LOCK (modes A–D): robust worst-case Top Pick from the full
   * eligible pool — separate from the pure hit-rate Top-10 list (contract
   * Option A). null = abstained; absent = rank E (Vault keeps its card).
   */
  lock?:    SafestLock | null;
  /** Set only when no eligible market remains for Top-N output. */
  skipped?: string;
  /** Data gaps logged while scoring (deduplicated). */
  gaps?:    string[];
  /** Per-factor notes for the ranked Top-10 (transparency). */
  rankingNotes?: string[];
  /**
   * Part 3 monitoring — final (redistributed) weight distribution of the
   * top-ranked market, plus which factors were unavailable for the match and
   * were excluded (their weight redistributed). One summary per match.
   */
  weightLog?:      string[];
  /** Union of factors excluded across the Top-10 (missing data signals). */
  missingFactors?: (FactorKey | ClassicFactorKey)[];
  /**
   * Match-level confidence verdict (see computeMatchConfidence). Always set
   * once markets were ranked, so the UI can show a warning — or the caller can
   * skip the match — when `confidence.lowConfidence` is true.
   */
  confidence?:     MatchConfidence;
  /** Human-readable confidence lines for the per-match monitoring log. */
  confidenceLog?:  string[];
}

const EMPTY_SELECTION = (reason: string, gaps: string[] = []): SelectionResult => ({
  top1: [], top3: [], top5: [], top10: [], skipped: reason, gaps,
});

function hasSevereInjury(team: TeamInjuryContext | null | undefined): boolean {
  if (!hasAnyInjuryData(team)) return false;
  return hasKeyPlayerOut(team) || (startersOut(team) ?? 0) >= 3;
}

function injurySeverityBlocksMarket(
  m: Market,
  context: RankingContext | null,
  homeName: string,
  awayName: string,
): boolean {
  const side = marketSpecificSide(m, homeName, awayName);
  if (side === "home") return hasSevereInjury(context?.injury?.home);
  if (side === "away") return hasSevereInjury(context?.injury?.away);
  return false;
}

function hardSafetyRejectReason(
  s: MarketScore,
  context: RankingContext | null,
  homeName: string,
  awayName: string,
): string | null {
  // NOTE: the historical-calibration floor is no longer an absolute cut — it
  // is enforced as the trusted/backfill TIER order in Step 6 so the Top-10 can
  // always be filled with fully-filtered verifiable markets. Injury severity
  // remains an absolute block for every pick in either tier.
  if (injurySeverityBlocksMarket(s.market, context, homeName, awayName)) {
    return "team-specific market blocked by injury severity filter";
  }
  return null;
}

// ─── Main selector ────────────────────────────────────────────────────────────

export function selectTopPicks(
  markets:        Market[],
  lam:            LambdaSet,
  homeName:       string,
  awayName:       string,
  confidenceMap?: Record<string, number>,
  opts?:          SelectOptions,
): SelectionResult {

  const rankingMode = resolveRankingMode(opts);
  console.log(rankingModeLogLine(rankingMode));
  recordDiagnosticObservation("selector.input", {
    rankingMode,
    inputCount: markets.length,
    inputIds: markets.map((market) => market.id),
  });
  if (rankingMode === 'E') {
    // Rank E keeps the Vault card contract — no SAFEST LOCK attachment.
    const result = rankVault(markets, lam, homeName, awayName, confidenceMap, opts);
    recordDiagnosticObservation("selector.result", {
      rankingMode,
      leaderIds: result.top1.map((market) => market.id),
      top10Ids: result.top10.map((market) => market.id),
      gaps: result.gaps ?? [],
    });
    return result;
  }

  const result = rankingMode === 'A'
    ? rankClassic(markets, lam, homeName, awayName, confidenceMap, opts)
    : rankingMode === 'C'
      ? rankHybrid(markets, lam, homeName, awayName, confidenceMap, opts)
      : rankingMode === 'D'
        ? rankConsensus(markets, lam, homeName, awayName, confidenceMap, opts)
        : rankNew(markets, lam, homeName, awayName, confidenceMap, opts);
  recordDiagnosticObservation("selector.result", {
    rankingMode,
    leaderIds: result.top1.map((market) => market.id),
    top10Ids: result.top10.map((market) => market.id),
    gaps: result.gaps ?? [],
  });

  // SAFEST LOCK (contract Option A): the ranked list above stays pure
  // hit-rate — the lock is a SEPARATE robust pick computed from the full
  // eligible pool, never from the list itself. Modes A–D only. Skipped
  // matches (empty Top-10) never crown a lock. A provisional integrity
  // fallback also abstains: its robust lock must not look Vault-qualified.
  const hasProvisionalFallback = result.top10.some(isProvisionalPick);
  result.lock = result.top10.length > 0 && !hasProvisionalFallback
    ? selectTop1Lock(markets, lambdaDisplayMap(lam), opts, result.top10, homeName, awayName)
    : null;
  return result;
}

/** Rank B — balanced 12-factor engine (no mode dispatch). */
export function rankNew(
  markets:        Market[],
  lam:            LambdaSet,
  homeName:       string,
  awayName:       string,
  confidenceMap?: Record<string, number>,
  opts?:          SelectOptions,
): SelectionResult {

  const gapLog = new Set<string>();

  // ── Step 1: Score every non-rejected market across all twelve factors ───────
  const scored = markets
    .filter((m) => !m.rejected)
    .map((m) => {
      const s = scoreMarket(m, lam, homeName, awayName, confidenceMap, opts);
      s.gaps.forEach((g) => gapLog.add(g));
      return s;
    });

  // Chip-only families (Consecutive Goals) are scored EXACTLY like every other
  // market — the full 12-factor composite + factor breakdown is attached here
  // so the dedicated UI chip can render scores — but they are then excluded
  // from every ranked output array below (top1/top3/top5/top10).
  for (const s of scored) {
    s.market.factors = labelledFactors(s);
    s.market.compositeScore = Math.round(s.composite * 100) / 100;
  }
  const rankable = scored.filter((s) => !isRankingExcluded(s.market));

  if (rankable.length === 0) {
    return EMPTY_SELECTION("No qualified markets to rank.", [...gapLog]);
  }

  // ── Step 2: Deterministic scan order for the safety-filter walk ───────────
  // Composite desc → loss prob asc → σ desc. This orders the CANDIDATE SCAN
  // only — the served Top-10 is ordered purely by hit rate in Step 6 (the
  // section label is "HIGHEST HIT RATE MARKETS").
  const ranked = [...rankable].sort((a, b) => {
    const dc = b.composite - a.composite;
    if (Math.abs(dc) > 1e-6) return dc;
    const dw = a.wrongProb - b.wrongProb;
    if (Math.abs(dw) > 1e-6) return dw;
    const dm = b.marginUnits - a.marginUnits;
    if (Math.abs(dm) > 1e-6) return dm;
    return a.market.id.localeCompare(b.market.id);
  });

  // ── Step 3: Hard safety filters BEFORE Top-10 assembly ────────────────────
  // Rejected candidates are skipped here so safety gates decide ELIGIBILITY
  // only — they never influence the order of the served list (Step 6 orders
  // strictly by hit rate). Injury severity remains an absolute block.
  const context = opts?.context ?? null;
  const hardQualified = ranked.filter((s) => {
    const reason = hardSafetyRejectReason(s, context, homeName, awayName);
    if (reason) {
      gapLog.add(`hard filter skipped ${s.market.id}: ${reason}`);
      return false;
    }
    return true;
  });
  if (hardQualified.length === 0) {
    return EMPTY_SELECTION(
      "No market remains after hard safety filters (injury severity).",
      [...gapLog],
    );
  }

  // ── Step 4: Safety net — block non-giant team-specific Under 3.5 Goals lines ─
  // PR #13 safety remains active; filtered lines are skipped and the selector
  // keeps walking down the ranked list to fill Top-N with qualified candidates.
  const topNQualified = hardQualified.filter((s) => {
    const blocked = isBlockedTeamSpecificUnder35Goals(s.market, homeName, awayName);
    if (blocked) gapLog.add(`safety net skipped ${s.market.id}: non-giant team-specific Under 3.5 Goals`);
    return !blocked;
  });
  if (topNQualified.length === 0) {
    return EMPTY_SELECTION(
      "No Top-N-eligible market remains after applying the team-goals safety net.",
      [...gapLog],
    );
  }

  // ── Step 5: Top-N slots require verifiable markets (settleable picks) ──────
  const verifiableRanked = topNQualified.filter((s) => s.verifiable);
  if (verifiableRanked.length === 0) {
    return EMPTY_SELECTION(
      "No verifiable market remains after scoring and hard safety filters — match skipped.",
      [...gapLog],
    );
  }

  // ── Step 5b: Hard Vault-integrity eligibility (fail-closed) ───────────────
  const filteredRanked = applyVaultIntegrityFeedFilter(verifiableRanked, lam, homeName, awayName, opts, gapLog);
  const vaultSelection = selectVaultIntegrityCandidates(
    verifiableRanked, filteredRanked, lam, homeName, awayName, opts, gapLog,
  );
  const rankedForSelection = vaultSelection.ranked;
  if (rankedForSelection.length === 0) {
    return EMPTY_SELECTION(
      vaultSelection.degraded
        ? VAULT_FALLBACK_EMPTY_REASON
        : "No market remains after Vault integrity gates — feed suppressed (fail-closed).",
      [...gapLog],
    );
  }

  // ── Step 6: Top-10 = ten highest model probabilities (label contract) ─────
  // The section is labelled "TOP 10 HIGHEST HIT RATE MARKETS": ordering is
  // hit rate (model probability) descending and nothing else — no
  // calibration floor, no trusted/backfill tier padding, no composite
  // ordering, no diversity dedupe. The gates above still define eligibility.
  const top10Scores = top10ByHitRate(rankedForSelection);
  const top10 = top10Scores.map((s) => s.market);

  const backfilledCount = top10Scores.filter(
    (s) => s.effectiveHitRate < MIN_CALIBRATION_HIT_RATE,
  ).length;
  if (backfilledCount > 0) {
    gapLog.add(
      `${backfilledCount}/10 top-10 picks sit below the 85% calibration reference — reported to the confidence gate only; list membership is pure hit rate`,
    );
  }

  // ── Step 7: Part 3 logging — missing factors + final weight distribution ──
  const excludedUnion = new Set<FactorKey>();
  for (const s of top10Scores) s.excludedFactors.forEach((f) => excludedUnion.add(f));
  const lead = top10Scores[0];
  const weightLog: string[] = [];
  if (lead) {
    weightLog.push(
      `final weights: ${ALL_FACTOR_KEYS
        .filter((k) => lead.appliedWeights[k] !== undefined)
        .map((k) => `${k} ${((lead.appliedWeights[k] ?? 0) * 100).toFixed(1)}%`)
        .join(", ")} (Σ = ${(ALL_FACTOR_KEYS.reduce((sum, k) => sum + (lead.appliedWeights[k] ?? 0), 0) * 100).toFixed(0)}%)`,
    );
  }
  if (excludedUnion.size) {
    weightLog.push(`missing factors (weight redistributed): ${[...excludedUnion].join(", ")}`);
  }
  console.log(
    `[selector] ${homeName} vs ${awayName} — top10: ${top10.length}/10` +
    (backfilledCount ? ` (sub-85% calibration: ${backfilledCount})` : "") +
    (excludedUnion.size ? ` | missing: ${[...excludedUnion].join(",")}` : " | all factors available") +
    (lead ? ` | ${weightLog[0]}` : ""),
  );

  // ── Step 8: Match-level confidence gate ───────────────────────────────────
  // The ranking is done; now decide whether this match is worth betting at all.
  // Low-confidence matches are either flagged (UI warning), trimmed to the
  // safest few picks, or skipped outright — configurable per caller.
  const cfg = resolveConfidenceOptions(opts?.confidence);
  const confidence = computeMatchConfidence(top10Scores, opts, { backfillPicks: backfilledCount });

  const shouldSkip = cfg.enabled && cfg.policy === "skip" && confidence.score < cfg.threshold;
  const belowSkipFloor = cfg.enabled && cfg.policy !== "flag" && confidence.score < cfg.skipThreshold;
  const shouldTrim = cfg.enabled && cfg.policy === "trim" && confidence.lowConfidence;

  let finalPicks = top10;
  if (shouldSkip || belowSkipFloor) {
    confidence.action = "skipped";
    confidence.picksReturned = 0;
    finalPicks = [];
  } else if (shouldTrim) {
    confidence.action = "reduced";
    finalPicks = top10.slice(0, cfg.lowConfidencePickCount);
    confidence.picksReturned = finalPicks.length;
  } else {
    confidence.action = "full";
    confidence.picksReturned = finalPicks.length;
  }

  confidence.summary =
    `confidence ${confidence.scorePct.toFixed(1)}% (${confidence.level}) ` +
    `vs threshold ${(confidence.threshold * 100).toFixed(0)}% → ` +
    (confidence.action === "skipped"
      ? "match SKIPPED (no picks returned)"
      : confidence.action === "reduced"
        ? `reduced to Top-${confidence.picksReturned}`
        : `full Top-${confidence.picksReturned}`);

  const confidenceLog = [
    confidence.summary,
    ...confidence.reasons.map((r) => `· ${r}`),
  ];

  // Monitoring: one confidence line per match.
  console.log(
    `[selector][confidence] ${homeName} vs ${awayName} — score ${confidence.scorePct.toFixed(1)}% ` +
    `(${confidence.level}) | cal ${(confidence.components.calibration.score * 100).toFixed(1)}% ` +
    `| factors ${(confidence.components.factorCoverage.score * 100).toFixed(1)}% ` +
    `(${confidence.avgFactorsAvailable.toFixed(1)}/${confidence.totalFactors}) ` +
    `| source ${confidence.components.sourceQuality.available
      ? `${(confidence.components.sourceQuality.score * 100).toFixed(1)}% [${confidence.sourceTier}: ${confidence.sources.join("+") || "n/a"}]`
      : "unavailable (weight redistributed)"} ` +
    `| backfill ${confidence.backfillPicks}/${top10.length} ` +
    `| threshold ${(confidence.threshold * 100).toFixed(0)}% | policy ${confidence.policy} ` +
    `→ ${confidence.action.toUpperCase()} (${confidence.picksReturned} picks)`,
  );

  if (confidence.action === "skipped") {
    return {
      ...EMPTY_SELECTION(
        `Low confidence (${confidence.scorePct.toFixed(1)}% < ${(confidence.threshold * 100).toFixed(0)}%) — match skipped by the confidence gate.`,
        [...gapLog],
      ),
      rankingNotes: top10.map((m) => {
        const s = scored.find((x) => x.market.id === m.id);
        return s ? s.notes : `${m.name} · ${m.selection}`;
      }),
      weightLog,
      missingFactors: [...excludedUnion],
      confidence,
      confidenceLog,
    };
  }

  // Strict hit-rate order is the contract — no post-ranking reordering.
  const orderedPicks = vaultSelection.degraded
    ? markProvisionalPicks(finalPicks, (market) => vaultIntegrityFallbackReason(market, lam, homeName, awayName, opts))
    : finalPicks;

  // ── Step 10: Factor transparency ──────────────────────────────────────────
  // Attach the 12-factor breakdown + composite score to every returned pick as
  // NEW additive fields (`factors` + `compositeScore`). No existing field is
  // renamed, removed or restructured — the Top-10 array shape is unchanged.
  for (const m of orderedPicks) {
    const s = scored.find((x) => x.market.id === m.id);
    if (!s) continue;
    m.factors = labelledFactors(s);
    m.compositeScore = Math.round(s.composite * 100) / 100;
  }

  {
    const top1 = orderedPicks[0];
    console.log("[Ranking] Mode B Top 1:", top1?.name, "score:", top1?.compositeScore);
  }

  return {
    top1:  orderedPicks.slice(0, 1),
    top3:  orderedPicks.slice(0, 3),
    top5:  orderedPicks.slice(0, 5),
    top10: orderedPicks,
    gaps:         [...gapLog],
    rankingNotes: orderedPicks.map((m) => {
      const s = scored.find((x) => x.market.id === m.id);
      return s ? s.notes : `${m.name} · ${m.selection}`;
    }),
    weightLog,
    missingFactors: [...excludedUnion],
    confidence,
    confidenceLog,
  };
}

// ─── Hybrid selection (Rank C) ───────────────────────────────────────────────
// Rank C combines Rank A (Classic 11-factor) and Rank B (12-Factor) into one
// unified Top 10. Both engines score every market in the pool EXACTLY as they
// do in their own modes (their internals are untouched); Rank C only reads
// their outputs and combines them:
//
//     compositeScore = (scoreA + scoreB) / 2
//
// The averaged score remains the hybrid SCORECARD attached to every pick;
// the served Top-10 itself is ordered like every other labelled mode — pure
// hit rate (model probability) descending, no tiers, no post-ranking
// reordering. The downstream pipeline applies in the same order as the other
// modes: injury-severity hard filter → non-giant Under-3.5 safety net →
// verifiability gate → Top-10 by hit rate → confidence gate.
//
// The match-level confidence verdict is likewise the average of the two
// engines' own (unchanged) verdicts on the resulting Top-10 set.

interface HybridScore {
  market: Market;
  /** Averaged composite: (Classic + 12-Factor) / 2 — the hybrid final score. */
  composite:        number;
  /** Classic 11-factor composite (Rank A output). */
  compositeA:       number;
  /** 12-Factor composite (Rank B output). */
  compositeB:       number;
  /** Averaged effective hit rate — reported to the confidence gate. */
  effectiveHitRate: number;
  /** Consensus loss probability (1 − effectiveHitRate) for tiebreaks. */
  wrongProb:        number;
  /** Averaged σ-cushion vs the line (third tiebreak). */
  marginUnits:      number;
  verifiable:       boolean;
  /** Full Classic (Rank A) score — kept for the confidence gate + transparency. */
  classic:          ClassicMarketScore;
  /** Full 12-Factor (Rank B) score — kept for the confidence gate + transparency. */
  balanced:         MarketScore;
}

function hybridNote(s: HybridScore): string {
  return `hybrid composite=${s.composite.toFixed(3)} (A Classic=${s.compositeA.toFixed(3)} + B 12-Factor=${s.compositeB.toFixed(3)}) loss=${(s.wrongProb * 100).toFixed(1)}%`;
}

/**
 * Blend the two engines' confidence verdicts for a hybrid (Rank C) selection.
 * Each engine scores the SAME Top-10 set with its own gate (unchanged
 * internals); the hybrid verdict averages the two, mirroring the hybrid
 * composite rule. `cfg` is the shared resolved gate configuration.
 */
function averageMatchConfidence(
  a:   MatchConfidence,
  b:   MatchConfidence,
  cfg: Required<ConfidenceOptions>,
): MatchConfidence {
  const score = clamp((a.score + b.score) / 2, 0, 1);

  const componentKeys = Object.keys(CONFIDENCE_WEIGHTS) as ConfidenceComponentKey[];
  const components = componentKeys.reduce((acc, k) => {
    const ca = a.components[k];
    const cb = b.components[k];
    acc[k] = {
      score:     clamp((ca.score + cb.score) / 2, 0, 1),
      weight:    ca.weight,
      applied:   (ca.applied + cb.applied) / 2,
      available: ca.available && cb.available,
      detail:    `A ${ca.detail} || B ${cb.detail}`,
    };
    return acc;
  }, {} as Record<ConfidenceComponentKey, ConfidenceComponent>);

  return {
    score,
    scorePct: Math.round(score * 1000) / 10,
    level:         score < cfg.skipThreshold ? "VERY_LOW" : score < cfg.threshold ? "LOW" : "HIGH",
    lowConfidence: cfg.enabled && score < cfg.threshold,
    action:        "full",            // finalised by the gate in rankHybrid()
    picksReturned: a.picksReturned,   // finalised by the gate in rankHybrid()
    threshold:     cfg.threshold,
    skipThreshold: cfg.skipThreshold,
    policy:        cfg.policy,
    components,
    avgCalibration:      (a.avgCalibration + b.avgCalibration) / 2,
    avgFactorsAvailable: (a.avgFactorsAvailable + b.avgFactorsAvailable) / 2,
    totalFactors:        b.totalFactors,
    missingFactors:      [...new Set([...a.missingFactors, ...b.missingFactors])],
    sourceTier:          a.sourceTier,
    sources:             a.sources,
    backfillPicks:       a.backfillPicks,
    reasons: [
      ...a.reasons.map((r) => `[A Classic] ${r}`),
      ...b.reasons.map((r) => `[B 12-Factor] ${r}`),
    ],
    summary: "",                      // finalised by the gate in rankHybrid()
  };
}

export function rankHybrid(
  markets:        Market[],
  lam:            LambdaSet,
  homeName:       string,
  awayName:       string,
  confidenceMap?: Record<string, number>,
  opts?:          SelectOptions,
): SelectionResult {
  const gapLog  = new Set<string>();
  const context = opts?.context ?? null;

  // ── Step 1: Score every non-rejected market with BOTH engines ──────────────
  // rankClassic (Classic 11-factor) and rankNew (12-Factor) each score the
  // pool internally exactly as they would on their own; Rank C reads their
  // per-market outputs and averages them: (scoreA + scoreB) / 2.
  const scored: HybridScore[] = markets
    .filter((m) => !m.rejected)
    .map((m) => {
      const classic  = scoreMarketClassic(m, lam, homeName, awayName, confidenceMap, opts);
      const balanced = scoreMarket(m, lam, homeName, awayName, confidenceMap, opts);
      classic.gaps.forEach((g) => gapLog.add(g));
      balanced.gaps.forEach((g) => gapLog.add(g));
      const composite = (classic.composite + balanced.composite) / 2;
      const effectiveHitRate = (classic.effectiveHitRate + balanced.effectiveHitRate) / 2;
      return {
        market: m,
        composite:        clamp(composite, 0, 1),
        compositeA:       classic.composite,
        compositeB:       balanced.composite,
        effectiveHitRate: clamp(effectiveHitRate, 0, 1),
        wrongProb:        clamp(1 - effectiveHitRate, 0, 1),
        marginUnits:      (classic.marginUnits + balanced.marginUnits) / 2,
        verifiable:       balanced.verifiable,
        classic,
        balanced,
      };
    });

  // Chip-only families (Consecutive Goals) are scored by BOTH engines exactly
  // like every other market — the averaged composite + 12-factor breakdown are
  // attached here for the dedicated UI chip — then excluded from every ranked
  // output array (top1/top3/top5/top10).
  for (const s of scored) {
    s.market.factors = labelledFactors(s.balanced);
    s.market.compositeScore = Math.round(s.composite * 100) / 100;
  }
  const rankable = scored.filter((s) => !isRankingExcluded(s.market));

  if (rankable.length === 0) {
    return EMPTY_SELECTION("No qualified markets to rank.", [...gapLog]);
  }

  // ── Step 2: Deterministic ranking by the AVERAGED composite ────────────────
  // Composite desc → loss prob asc → σ-cushion desc → id. The market with the
  // highest average score leads before the contextual filters below.
  const comparator = (a: HybridScore, b: HybridScore) => {
    const dc = b.composite - a.composite;
    if (Math.abs(dc) > 1e-6) return dc;
    const dw = a.wrongProb - b.wrongProb;
    if (Math.abs(dw) > 1e-6) return dw;
    const dm = b.marginUnits - a.marginUnits;
    if (Math.abs(dm) > 1e-6) return dm;
    return a.market.id.localeCompare(b.market.id);
  };
  const ranked = [...rankable].sort(comparator);

  // ── Step 3: Hard safety filters BEFORE Top-10 assembly (injury severity) ──
  const hardQualified = ranked.filter((s) => {
    const blocked = injurySeverityBlocksMarket(s.market, context, homeName, awayName);
    if (blocked) gapLog.add(`hard filter skipped ${s.market.id}: team-specific market blocked by injury severity filter`);
    return !blocked;
  });
  if (hardQualified.length === 0) {
    return EMPTY_SELECTION(
      "No market remains after hard safety filters (injury severity).",
      [...gapLog],
    );
  }

  // ── Step 4: Safety net — block non-giant team-specific Under 3.5 Goals ─────
  const topNQualified = hardQualified.filter((s) => {
    const blocked = isBlockedTeamSpecificUnder35Goals(s.market, homeName, awayName);
    if (blocked) gapLog.add(`safety net skipped ${s.market.id}: non-giant team-specific Under 3.5 Goals`);
    return !blocked;
  });
  if (topNQualified.length === 0) {
    return EMPTY_SELECTION(
      "No Top-N-eligible market remains after applying the team-goals safety net.",
      [...gapLog],
    );
  }

  // ── Step 5: Top-N slots require verifiable markets (settleable picks) ──────
  const verifiableRanked = topNQualified.filter((s) => s.verifiable);
  if (verifiableRanked.length === 0) {
    return EMPTY_SELECTION(
      "No verifiable market remains after scoring and hard safety filters — match skipped.",
      [...gapLog],
    );
  }

  // ── Step 5b: Hard Vault-integrity eligibility (fail-closed) ───────────────
  const filteredRanked = applyVaultIntegrityFeedFilter(verifiableRanked, lam, homeName, awayName, opts, gapLog);
  const vaultSelection = selectVaultIntegrityCandidates(
    verifiableRanked, filteredRanked, lam, homeName, awayName, opts, gapLog,
  );
  const rankedForSelection = vaultSelection.ranked;
  if (rankedForSelection.length === 0) {
    return EMPTY_SELECTION(
      vaultSelection.degraded
        ? VAULT_FALLBACK_EMPTY_REASON
        : "No market remains after Vault integrity gates — feed suppressed (fail-closed).",
      [...gapLog],
    );
  }

  // ── Step 6: Top-10 = ten highest model probabilities (label contract) ─────
  // The section is labelled "TOP 10 HIGHEST HIT RATE MARKETS": ordering is
  // hit rate (model probability) descending and nothing else — no
  // calibration floor, no trusted/backfill tier padding, no composite
  // ordering, no diversity dedupe. The gates above still define eligibility.
  const top10Scores = top10ByHitRate(rankedForSelection);
  const top10 = top10Scores.map((s) => s.market);

  const backfilledCount = top10Scores.filter(
    (s) => s.effectiveHitRate < MIN_CALIBRATION_HIT_RATE,
  ).length;
  if (backfilledCount > 0) {
    gapLog.add(
      `${backfilledCount}/10 top-10 picks sit below the 85% calibration reference — reported to the confidence gate only; list membership is pure hit rate`,
    );
  }

  // ── Step 7: Logging — hybrid composite + missing factors per engine ────────
  const excludedUnionA = new Set<ClassicFactorKey>();
  for (const s of top10Scores) s.classic.excludedFactors.forEach((f) => excludedUnionA.add(f));
  const excludedUnionB = new Set<FactorKey>();
  for (const s of top10Scores) s.balanced.excludedFactors.forEach((f) => excludedUnionB.add(f));
  const lead = top10Scores[0];
  const weightLog: string[] = [];
  if (lead) {
    weightLog.push(
      `hybrid composite = average of Classic (A=${lead.compositeA.toFixed(3)}) and 12-Factor (B=${lead.compositeB.toFixed(3)}) composites`,
    );
  }
  const missingA = ALL_CLASSIC_KEYS.filter((k) => excludedUnionA.has(k));
  const missingB = ALL_FACTOR_KEYS.filter((k) => excludedUnionB.has(k));
  if (missingA.length) weightLog.push(`missing factors — Classic A (weight redistributed): ${missingA.join(", ")}`);
  if (missingB.length) weightLog.push(`missing factors — 12-Factor B (weight redistributed): ${missingB.join(", ")}`);
  console.log(
    `[selector] ${homeName} vs ${awayName} — top10: ${top10.length}/10 (hybrid C: Classic A + 12-Factor B, averaged)` +
    (backfilledCount ? ` (sub-85% calibration: ${backfilledCount})` : "") +
    (lead ? ` | top1 composite=${lead.composite.toFixed(3)} (A=${lead.compositeA.toFixed(3)} B=${lead.compositeB.toFixed(3)})` : ""),
  );

  // ── Step 8: Match-level confidence gate ────────────────────────────────────
  // Both engines run their own (unchanged) gate on the SAME Top-10 set; the
  // hybrid verdict is the average of the two, and the same flag/trim/skip
  // policy as every other mode is applied to it.
  const cfg = resolveConfidenceOptions(opts?.confidence);
  const confA = computeMatchConfidenceClassic(top10Scores.map((s) => s.classic), opts, { backfillPicks: backfilledCount });
  const confB = computeMatchConfidence(top10Scores.map((s) => s.balanced), opts, { backfillPicks: backfilledCount });
  const confidence = averageMatchConfidence(confA, confB, cfg);

  const shouldSkip = cfg.enabled && cfg.policy === "skip" && confidence.score < cfg.threshold;
  const belowSkipFloor = cfg.enabled && cfg.policy !== "flag" && confidence.score < cfg.skipThreshold;
  const shouldTrim = cfg.enabled && cfg.policy === "trim" && confidence.lowConfidence;

  let finalPicks = top10;
  if (shouldSkip || belowSkipFloor) {
    confidence.action = "skipped";
    confidence.picksReturned = 0;
    finalPicks = [];
  } else if (shouldTrim) {
    confidence.action = "reduced";
    finalPicks = top10.slice(0, cfg.lowConfidencePickCount);
    confidence.picksReturned = finalPicks.length;
  } else {
    confidence.action = "full";
    confidence.picksReturned = finalPicks.length;
  }

  confidence.summary =
    `confidence ${confidence.scorePct.toFixed(1)}% (${confidence.level}) ` +
    `vs threshold ${(confidence.threshold * 100).toFixed(0)}% → ` +
    (confidence.action === "skipped"
      ? "match SKIPPED (no picks returned)"
      : confidence.action === "reduced"
        ? `reduced to Top-${confidence.picksReturned}`
        : `full Top-${confidence.picksReturned}`);

  const confidenceLog = [
    confidence.summary,
    ...confidence.reasons.map((r) => `· ${r}`),
  ];

  // Monitoring: one confidence line per match.
  console.log(
    `[selector][confidence] ${homeName} vs ${awayName} — score ${confidence.scorePct.toFixed(1)}% ` +
    `(${confidence.level}) | cal ${(confidence.components.calibration.score * 100).toFixed(1)}% ` +
    `| factors ${(confidence.components.factorCoverage.score * 100).toFixed(1)}% ` +
    `(${confidence.avgFactorsAvailable.toFixed(1)}/${confidence.totalFactors}) ` +
    `| source ${confidence.components.sourceQuality.available
      ? `${(confidence.components.sourceQuality.score * 100).toFixed(1)}% [${confidence.sourceTier}: ${confidence.sources.join("+") || "n/a"}]`
      : "unavailable (weight redistributed)"} ` +
    `| backfill ${confidence.backfillPicks}/${top10.length} ` +
    `| threshold ${(confidence.threshold * 100).toFixed(0)}% | policy ${confidence.policy} ` +
    `→ ${confidence.action.toUpperCase()} (${confidence.picksReturned} picks)`,
  );

  if (confidence.action === "skipped") {
    return {
      ...EMPTY_SELECTION(
        `Low confidence (${confidence.scorePct.toFixed(1)}% < ${(confidence.threshold * 100).toFixed(0)}%) — match skipped by the confidence gate.`,
        [...gapLog],
      ),
      rankingNotes: top10.map((m) => {
        const s = scored.find((x) => x.market.id === m.id);
        return s ? hybridNote(s) : `${m.name} · ${m.selection}`;
      }),
      weightLog,
      missingFactors: [...excludedUnionA, ...excludedUnionB],
      confidence,
      confidenceLog,
    };
  }

  // Strict hit-rate order is the contract — no post-ranking reordering.
  const orderedPicks = vaultSelection.degraded
    ? markProvisionalPicks(finalPicks, (market) => vaultIntegrityFallbackReason(market, lam, homeName, awayName, opts))
    : finalPicks;

  // ── Step 10: Factor transparency ───────────────────────────────────────────
  // Attach the hybrid composite (averaged score) to every returned pick; the
  // per-factor breakdown shown is the 12-Factor (Rank B) scorecard.
  for (const m of orderedPicks) {
    const s = scored.find((x) => x.market.id === m.id);
    if (!s) continue;
    m.factors = labelledFactors(s.balanced);
    m.compositeScore = Math.round(s.composite * 100) / 100;
  }

  return {
    top1:  orderedPicks.slice(0, 1),
    top3:  orderedPicks.slice(0, 3),
    top5:  orderedPicks.slice(0, 5),
    top10: orderedPicks,
    gaps:         [...gapLog],
    rankingNotes: orderedPicks.map((m) => {
      const s = scored.find((x) => x.market.id === m.id);
      return s ? hybridNote(s) : `${m.name} · ${m.selection}`;
    }),
    weightLog,
    missingFactors: [...excludedUnionA, ...excludedUnionB],
    confidence,
    confidenceLog,
  };
}
// ─── Consensus selection (Rank D) ────────────────────────────────────────────
// Rank D reads the completed Top-10 outputs from A, B and C. Each market gets
// its position in those three rankings; missing Top-10 entries receive rank 11.
// The final consensus order is avgRank asc, with Rank C's hybrid composite
// score as the first tiebreak (higher wins).

interface ConsensusScore {
  market: Market;
  rankA: number;
  rankB: number;
  rankC: number;
  avgRank: number;
  rankCComposite: number;
}

function cloneMarketForRanking(m: Market): Market {
  const clone: Market = {
    ...m,
    factors: m.factors ? { ...m.factors } : undefined,
  };
  // Degradation belongs to one served A–D result. Never let an internal clone
  // turn a previous provisional result into strict Vault/unanimity evidence.
  // Clear only our marker rather than deleting unrelated status values.
  if (clone.status === "PROVISIONAL") delete clone.status;
  delete clone.degraded;
  delete clone.degradationReason;
  return clone;
}

function cloneMarketsForRanking(markets: Market[]): Market[] {
  return markets.map(cloneMarketForRanking);
}

function marketRankMap(result: SelectionResult): Map<string, number> {
  const out = new Map<string, number>();
  result.top10.forEach((m, idx) => out.set(m.id, idx + 1));
  return out;
}

function marketByIdMap(result: SelectionResult): Map<string, Market> {
  const out = new Map<string, Market>();
  result.top10.forEach((m) => out.set(m.id, m));
  return out;
}

function averageThreeMatchConfidence(
  a:   MatchConfidence | undefined,
  b:   MatchConfidence | undefined,
  c:   MatchConfidence | undefined,
  cfg: Required<ConfidenceOptions>,
  picksReturned: number,
): MatchConfidence | undefined {
  if (!a || !b || !c) return a ?? b ?? c;
  const score = clamp((a.score + b.score + c.score) / 3, 0, 1);

  const componentKeys = Object.keys(CONFIDENCE_WEIGHTS) as ConfidenceComponentKey[];
  const components = componentKeys.reduce((acc, k) => {
    const ca = a.components[k];
    const cb = b.components[k];
    const cc = c.components[k];
    acc[k] = {
      score:     clamp((ca.score + cb.score + cc.score) / 3, 0, 1),
      weight:    ca.weight,
      applied:   (ca.applied + cb.applied + cc.applied) / 3,
      available: ca.available && cb.available && cc.available,
      detail:    `A ${ca.detail} || B ${cb.detail} || C ${cc.detail}`,
    };
    return acc;
  }, {} as Record<ConfidenceComponentKey, ConfidenceComponent>);

  return {
    score,
    scorePct: Math.round(score * 1000) / 10,
    level:         score < cfg.skipThreshold ? "VERY_LOW" : score < cfg.threshold ? "LOW" : "HIGH",
    lowConfidence: cfg.enabled && score < cfg.threshold,
    action:        "full",
    picksReturned,
    threshold:     cfg.threshold,
    skipThreshold: cfg.skipThreshold,
    policy:        cfg.policy,
    components,
    avgCalibration:      (a.avgCalibration + b.avgCalibration + c.avgCalibration) / 3,
    avgFactorsAvailable: (a.avgFactorsAvailable + b.avgFactorsAvailable + c.avgFactorsAvailable) / 3,
    totalFactors:        b.totalFactors,
    missingFactors:      [...new Set([...a.missingFactors, ...b.missingFactors, ...c.missingFactors])],
    sourceTier:          a.sourceTier,
    sources:             [...new Set([...a.sources, ...b.sources, ...c.sources])],
    backfillPicks:       Math.round((a.backfillPicks + b.backfillPicks + c.backfillPicks) / 3),
    reasons: [
      ...a.reasons.map((r) => `[A Classic] ${r}`),
      ...b.reasons.map((r) => `[B 12-Factor] ${r}`),
      ...c.reasons.map((r) => `[C Hybrid] ${r}`),
    ],
    summary: "",
  };
}

function consensusNote(s: ConsensusScore): string {
  return `consensus avgRank=${s.avgRank.toFixed(2)} (A=${s.rankA}, B=${s.rankB}, C=${s.rankC}; missing Top-10 = 11) · Rank C tiebreak=${s.rankCComposite.toFixed(3)}`;
}

export function rankConsensus(
  markets:        Market[],
  lam:            LambdaSet,
  homeName:       string,
  awayName:       string,
  confidenceMap?: Record<string, number>,
  opts?:          SelectOptions,
): SelectionResult {
  // Consensus evidence must come from strict A/B/C results. Run those probes
  // with fallback disabled first; only if all three are empty may we run the
  // existing statistical fallback pipelines for a provisional D result.
  const strictOpts: SelectOptions = { ...opts, allowVaultIntegrityFallback: false };
  let resultA = rankClassic(cloneMarketsForRanking(markets), lam, homeName, awayName, confidenceMap, strictOpts);
  let resultB = rankNew(cloneMarketsForRanking(markets), lam, homeName, awayName, confidenceMap, strictOpts);
  let resultC = rankHybrid(cloneMarketsForRanking(markets), lam, homeName, awayName, confidenceMap, strictOpts);

  const fallbackAllowed =
    opts?.allowVaultIntegrityFallback !== false &&
    !opts?.bypassVaultIntegrityFilter &&
    vaultFeedMinGates() > 0;
  const strictSkip = [resultA, resultB, resultC].some((result) => result.confidence?.action === "skipped");
  if (fallbackAllowed && !strictSkip && ![resultA, resultB, resultC].some((result) => result.top10.length > 0)) {
    const fallbackOpts: SelectOptions = { ...opts, allowVaultIntegrityFallback: true };
    const fallbackA = rankClassic(cloneMarketsForRanking(markets), lam, homeName, awayName, confidenceMap, fallbackOpts);
    const fallbackB = rankNew(cloneMarketsForRanking(markets), lam, homeName, awayName, confidenceMap, fallbackOpts);
    const fallbackC = rankHybrid(cloneMarketsForRanking(markets), lam, homeName, awayName, confidenceMap, fallbackOpts);
    if ([fallbackA, fallbackB, fallbackC].some((result) => result.top10.length > 0)) {
      resultA = fallbackA;
      resultB = fallbackB;
      resultC = fallbackC;
    }
  }

  const ranksA = marketRankMap(resultA);
  const ranksB = marketRankMap(resultB);
  const ranksC = marketRankMap(resultC);
  const marketsA = marketByIdMap(resultA);
  const marketsB = marketByIdMap(resultB);
  const marketsC = marketByIdMap(resultC);

  const candidateIds = new Set<string>([
    ...ranksA.keys(),
    ...ranksB.keys(),
    ...ranksC.keys(),
  ]);

  if (candidateIds.size === 0) {
    return EMPTY_SELECTION("No ranked markets available from A, B or C for consensus.", [
      ...(resultA.gaps ?? []),
      ...(resultB.gaps ?? []),
      ...(resultC.gaps ?? []),
    ]);
  }

  const scored: ConsensusScore[] = [...candidateIds].map((id) => {
    const rankA = ranksA.get(id) ?? 11;
    const rankB = ranksB.get(id) ?? 11;
    const rankC = ranksC.get(id) ?? 11;
    const market = marketsC.get(id) ?? marketsB.get(id) ?? marketsA.get(id)!;
    const rankCComposite = marketsC.get(id)?.compositeScore ?? 0;
    return {
      market: cloneMarketForRanking(market),
      rankA,
      rankB,
      rankC,
      avgRank: (rankA + rankB + rankC) / 3,
      rankCComposite,
    };
  });

  // Hard Vault-integrity eligibility (fail-closed) before ordering. The
  // strict A/B/C probes above use the same filter; this keeps Consensus
  // fail-closed even if its candidate set is built any other way. Only a zero
  // strict result can enter the explicitly provisional fallback below.
  const vaultGapLog = new Set<string>();
  const filteredScored = applyVaultIntegrityFeedFilter(scored, lam, homeName, awayName, opts, vaultGapLog);
  const vaultSelection = selectVaultIntegrityCandidates(
    scored, filteredScored, lam, homeName, awayName, opts, vaultGapLog,
  );
  const rankedForSelection = vaultSelection.ranked;
  if (rankedForSelection.length === 0) {
    return EMPTY_SELECTION(
      vaultSelection.degraded
        ? VAULT_FALLBACK_EMPTY_REASON
        : "No market remains after Vault integrity gates — feed suppressed (fail-closed).",
      [
        ...(resultA.gaps ?? []),
        ...(resultB.gaps ?? []),
        ...(resultC.gaps ?? []),
        ...vaultGapLog,
      ],
    );
  }

  // The label ("TOP 10 HIGHEST HIT RATE MARKETS") governs the served order:
  // consensus avgRank only defines the CANDIDATE SET (the A/B/C top-10
  // union); the list itself is the ten highest model probabilities, strictly
  // descending — no avgRank/composite ordering of the served list.
  const top10Scores = top10ByHitRate(rankedForSelection);
  // Chip-only families (Consecutive Goals) never enter a consensus ranked
  // output — defence in depth: the A/B/C pipelines already exclude them.
  let finalPicks = top10Scores.map((s) => s.market).filter((m) => !isRankingExcluded(m));

  const cfg = resolveConfidenceOptions(opts?.confidence);
  const confidence = averageThreeMatchConfidence(
    resultA.confidence,
    resultB.confidence,
    resultC.confidence,
    cfg,
    finalPicks.length,
  );

  if (confidence) {
    const shouldSkip = cfg.enabled && cfg.policy === "skip" && confidence.score < cfg.threshold;
    const belowSkipFloor = cfg.enabled && cfg.policy !== "flag" && confidence.score < cfg.skipThreshold;
    const shouldTrim = cfg.enabled && cfg.policy === "trim" && confidence.lowConfidence;

    if (shouldSkip || belowSkipFloor) {
      confidence.action = "skipped";
      confidence.picksReturned = 0;
      finalPicks = [];
    } else if (shouldTrim) {
      confidence.action = "reduced";
      finalPicks = finalPicks.slice(0, cfg.lowConfidencePickCount);
      confidence.picksReturned = finalPicks.length;
    } else {
      confidence.action = "full";
      confidence.picksReturned = finalPicks.length;
    }

    confidence.summary =
      `confidence ${confidence.scorePct.toFixed(1)}% (${confidence.level}) ` +
      `vs threshold ${(confidence.threshold * 100).toFixed(0)}% → ` +
      (confidence.action === "skipped"
        ? "match SKIPPED (no picks returned)"
        : confidence.action === "reduced"
          ? `reduced to Top-${confidence.picksReturned}`
          : `full Top-${confidence.picksReturned}`);
  }

  const confidenceLog = confidence
    ? [confidence.summary, ...confidence.reasons.map((r) => `· ${r}`)]
    : undefined;

  if (confidence?.action === "skipped") {
    return {
      ...EMPTY_SELECTION(
        `Low confidence (${confidence.scorePct.toFixed(1)}% < ${(confidence.threshold * 100).toFixed(0)}%) — match skipped by the confidence gate.`,
        [...new Set([...(resultA.gaps ?? []), ...(resultB.gaps ?? []), ...(resultC.gaps ?? [])])],
      ),
      rankingNotes: top10Scores.map(consensusNote),
      weightLog: [
        "consensus D = A/B/C top-10 union as the candidate set; served list ordered by hit rate (model probability) descending",
      ],
      missingFactors: [...new Set([...(resultA.missingFactors ?? []), ...(resultB.missingFactors ?? []), ...(resultC.missingFactors ?? [])])],
      confidence,
      confidenceLog,
    };
  }

  if (vaultSelection.degraded) {
    finalPicks = markProvisionalPicks(finalPicks, (market) =>
      vaultIntegrityFallbackReason(market, lam, homeName, awayName, opts));
  }

  for (const m of finalPicks) {
    const s = top10Scores.find((x) => x.market.id === m.id);
    if (!s) continue;
    m.compositeScore = Math.round(s.avgRank * 1000) / 1000;
    m.factors = {
      "Consensus Avg Rank": Math.round(s.avgRank * 1000) / 1000,
      "Rank A Position": s.rankA,
      "Rank B Position": s.rankB,
      "Rank C Position": s.rankC,
      "Rank C Tiebreak Score": Math.round(s.rankCComposite * 1000) / 1000,
    };
  }

  const lead = top10Scores[0];
  console.log(
    `[selector] ${homeName} vs ${awayName} — top10: ${top10Scores.length}/10 (consensus D: average rank positions A+B+C)` +
    (lead ? ` | top1 avgRank=${lead.avgRank.toFixed(2)} (A=${lead.rankA} B=${lead.rankB} C=${lead.rankC})` : ""),
  );
  console.log("[Ranking] Mode D Top 1:", finalPicks[0]?.name, "avgRank:", finalPicks[0]?.compositeScore);

  return {
    top1:  finalPicks.slice(0, 1),
    top3:  finalPicks.slice(0, 3),
    top5:  finalPicks.slice(0, 5),
    top10: finalPicks,
    gaps: [...new Set([...(resultA.gaps ?? []), ...(resultB.gaps ?? []), ...(resultC.gaps ?? []), ...vaultGapLog])],
    rankingNotes: finalPicks.map((m) => {
      const s = top10Scores.find((x) => x.market.id === m.id);
      return s ? consensusNote(s) : `${m.name} · ${m.selection}`;
    }),
    weightLog: [
      "consensus D = A/B/C top-10 union as the candidate set; served list ordered by hit rate (model probability) descending",
    ],
    missingFactors: [...new Set([...(resultA.missingFactors ?? []), ...(resultB.missingFactors ?? []), ...(resultC.missingFactors ?? [])])],
    confidence,
    confidenceLog,
  };
}

// ─── Vault selection (Rank E) ────────────────────────────────────────────────
// Rank E is a three-pick Vault shortlist over the full eligible market pool,
// not a weighted A–D Top-3 union. Its original four gates remain the definition
// of a Vault-qualified pick:
//   1. the exact market is final Top-1 in A, B, C and D;
//   2. dominant-side goal λ > 2.5 and opposing-side λ < 0.8;
//   3. directly matched current price with model hitRate >= implied + 0.20;
//   4. six-hour odds movement is stable/shortening (never drifting/unknown).
// Qualified picks rank first. If fewer than three markets pass all four gates,
// E fills remaining slots with eligible candidates by passed-gate count, direct
// edge, then model hitRate. Each fallback is explicitly marked provisional and
// lists its failed gates; it is never presented as having passed Vault protocol.
const VAULT_MAX_PICKS = 3;
const VAULT_DOMINANT_LAMBDA_MIN = 2.5;
const VAULT_OPPOSING_LAMBDA_MAX = 0.8;
const VAULT_MIN_VALUE_EDGE = 0.2;

function impliedProbabilityFromDecimalOdds(decimalOdds: number | null | undefined): number | null {
  if (typeof decimalOdds !== "number" || !Number.isFinite(decimalOdds) || decimalOdds <= 1) return null;
  const implied = 1 / decimalOdds;
  return implied > 0 && implied < 1 ? implied : null;
}

function impliedProbabilityFromAmericanOdds(americanOdds: number | null | undefined): number | null {
  if (typeof americanOdds !== "number" || !Number.isFinite(americanOdds) || americanOdds === 0) return null;
  const implied = americanOdds > 0
    ? 100 / (americanOdds + 100)
    : Math.abs(americanOdds) / (Math.abs(americanOdds) + 100);
  return implied > 0 && implied < 1 ? implied : null;
}

function matchResultSideForVault(
  m: Market,
  homeName: string,
  awayName: string,
): "home" | "draw" | "away" | null {
  const selection = m.selection.trim().toLowerCase();
  if (selection === "draw" || selection.includes("draw")) return "draw";
  if (/\bhome\b/.test(selection)) return "home";
  if (/\baway\b/.test(selection)) return "away";

  const selectionAndName = normalizeClubName(`${m.selection} ${m.name}`);
  const home = normalizeClubName(homeName);
  const away = normalizeClubName(awayName);
  const mentionsHome = !!home && selectionAndName.includes(home);
  const mentionsAway = !!away && selectionAndName.includes(away);
  if (mentionsHome === mentionsAway) return null;
  return mentionsHome ? "home" : "away";
}

/** Current, market-matched bookmaker implied probability; never uses fairOdds or a neighboring market. */
function vaultMarketImpliedProbability(
  m: Market,
  homeName: string,
  awayName: string,
  context: RankingContext | null,
): number | null {
  const odds = context?.odds;
  if (odds) {
    if (m.name.startsWith("Match Result")) {
      const side = matchResultSideForVault(m, homeName, awayName);
      const americanOdds = side === "home" ? odds.homeML
        : side === "draw" ? odds.drawML
          : side === "away" ? odds.awayML : undefined;
      const implied = impliedProbabilityFromAmericanOdds(americanOdds);
      if (implied !== null) return implied;
    }

    if (/Double Chance/i.test(m.name)) {
      const key = /\b1X\b/i.test(m.name) ? "1X"
        : /\b12\b/i.test(m.name) ? "12"
          : /\bX2\b/i.test(m.name) ? "X2" : null;
      const implied = key ? impliedProbabilityFromDecimalOdds(odds.doubleChance?.[key]) : null;
      if (implied !== null) return implied;
    }

    const line = lineOf(m);
    if (
      /Total Goals O\/U/i.test(m.name) &&
      line !== null &&
      typeof odds.overUnder === "number" &&
      Math.abs(line - odds.overUnder) < 0.01
    ) {
      const americanOdds = isOverSelection(m) ? odds.overOdds
        : isUnderSelection(m) ? odds.underOdds : undefined;
      const implied = impliedProbabilityFromAmericanOdds(americanOdds);
      if (implied !== null) return implied;
    }
  }

  // Market.marketOdds is a direct decimal quote when populated. Do not fall
  // back to fairOdds: that would compare the model to itself, not the market.
  return impliedProbabilityFromDecimalOdds(m.marketOdds);
}

function marketMoveForVault(m: Market, volatility: MarketVolatilityContext): number | null {
  const movementByMarket = volatility.marketMovePctLast6h ?? {};
  const marketEntries = Object.entries(movementByMarket);
  if (marketEntries.length > 0) {
    const lowerId = m.id.toLowerCase();
    const lowerName = m.name.toLowerCase();
    const matched = marketEntries.find(([key]) =>
      key.toLowerCase() === lowerId || key.toLowerCase() === lowerName,
    );
    const move = matched?.[1];
    return typeof move === "number" && Number.isFinite(move) && move >= 0 ? move : null;
  }

  const overall = volatility.maxMovePctLast6h;
  return typeof overall === "number" && Number.isFinite(overall) && overall >= 0 ? overall : null;
}

/** True only when source-confirmed six-hour movement does not indicate adverse drift. */
function vaultOddsDidNotDriftAgainstSelection(
  m: Market,
  context: RankingContext | null,
): boolean {
  const volatility = context?.marketVolatility;
  if (!volatility || volatility.dataAvailable !== true) return false;

  // A direction without a measured six-hour move (or a move belonging to a
  // different market) is not enough evidence to admit a pick.
  const move = marketMoveForVault(m, volatility);
  if (move === null) return false;

  // Direction, when supplied, is authoritative: a shorter price is favorable;
  // a drifting (longer) price is explicitly against the selected outcome.
  if (volatility.direction === "drifting") return false;
  if (volatility.direction === "shortening" || volatility.direction === "stable") return true;
  if (volatility.stable === true) return true;

  // A zero move is sufficient even when the feed did not label its direction.
  return move === 0;
}

/** Inputs for the shared Vault-integrity predicate (pure; no I/O). */
export interface VaultIntegrityContext {
  lam: LambdaSet;
  stats?: CanonicalMatchStats | null;
  homeName: string;
  awayName: string;
  context?: RankingContext | null;
  /** Rank E only: the A–D unanimity result, including unavailable evidence. */
  unanimousTop1?: UnanimousTop1Gate;
}

export interface VaultIntegrityStatus {
  /** Feed-gate count (0..4): λ divergence, matched quote, edge ≥ 0.20, movement. */
  passedGates: number;
  totalGates: 4;
  /** Feed-gate failure reasons (quote and edge listed separately). */
  failed: string[];
  lambdaDivergence: boolean;
  hasMatchedQuote: boolean;
  valueEdge: boolean;
  favorableMovement: boolean;
  unanimousTop1: UnanimousTop1Gate;
  impliedProbability: number | null;
  modelEdge: number | null;
}

/**
 * Shared pure Vault-integrity predicate: the single evaluation of the four
 * data-integrity gates used both by Rank E (which additionally counts its
 * unanimity gate and bundles quote+edge as its original Gate 3 — see
 * rankVault) and by the hard fail-closed feed filter in modes A–D.
 * No new math: λ divergence, matched-quote lookups, the 0.20 edge test and
 * the six-hour movement test are the existing Vault definitions verbatim.
 */
export function vaultIntegrityStatus(market: Market, ctx: VaultIntegrityContext): VaultIntegrityStatus {
  const effectiveLam = effectiveLambdas(ctx.lam, ctx.stats ?? null);
  const highLambda = Math.max(effectiveLam.homeGoals, effectiveLam.awayGoals);
  const lowLambda = Math.min(effectiveLam.homeGoals, effectiveLam.awayGoals);
  const lambdaDivergence =
    Number.isFinite(effectiveLam.homeGoals) &&
    Number.isFinite(effectiveLam.awayGoals) &&
    effectiveLam.homeGoals >= 0 &&
    effectiveLam.awayGoals >= 0 &&
    highLambda > VAULT_DOMINANT_LAMBDA_MIN &&
    lowLambda < VAULT_OPPOSING_LAMBDA_MAX;

  const context = ctx.context ?? null;
  const impliedProbability = vaultMarketImpliedProbability(market, ctx.homeName, ctx.awayName, context);
  const validModelRate = Number.isFinite(market.hitRate) && market.hitRate >= 0 && market.hitRate <= 1;
  const modelEdge = impliedProbability !== null && validModelRate
    ? market.hitRate - impliedProbability
    : null;
  const hasMatchedQuote = impliedProbability !== null;
  const valueEdge = modelEdge !== null && modelEdge + Number.EPSILON >= VAULT_MIN_VALUE_EDGE;
  const favorableMovement = vaultOddsDidNotDriftAgainstSelection(market, context);

  const failed: string[] = [];
  if (!lambdaDivergence) {
    failed.push(
      `goal λ divergence not met (requires max > ${VAULT_DOMINANT_LAMBDA_MIN} and min < ${VAULT_OPPOSING_LAMBDA_MAX})`,
    );
  }
  if (!hasMatchedQuote) {
    failed.push("no directly matched current bookmaker quote");
  }
  if (!valueEdge) {
    failed.push(
      impliedProbability === null
        ? "model edge unavailable without a directly matched current bookmaker quote"
        : validModelRate
          ? `direct model edge is below ${(VAULT_MIN_VALUE_EDGE * 100).toFixed(0)} percentage points`
          : "model hit rate is invalid",
    );
  }
  if (!favorableMovement) {
    failed.push("six-hour movement is missing or drifting against the selection");
  }

  return {
    passedGates: 4 - failed.length,
    totalGates: 4,
    failed,
    lambdaDivergence,
    hasMatchedQuote,
    valueEdge,
    favorableMovement,
    // The feed filter uses only the four fields above for eligibility. The
    // unanimity field is informational here; Rank E supplies its own tri-state
    // result and never treats an omitted/missing leader as a pass.
    unanimousTop1: ctx.unanimousTop1 ?? "UNKNOWN",
    impliedProbability,
    modelEdge,
  };
}

// Serialized missing-value markers are not market IDs. In particular, the
// diagnostic report encodes an undefined leader as "__undefined__"; treating
// that non-empty string as a leader would turn four missing leaders into a
// false unanimous result.
const NON_PICK_LEADER_IDS: ReadonlySet<string> = new Set([
  "__undefined__",
  "__null__",
  "undefined",
  "null",
]);

function isUsableLeaderId(id: string | null | undefined): id is string {
  if (typeof id !== "string") return false;
  const normalized = id.trim().toLowerCase();
  return normalized.length > 0 && !NON_PICK_LEADER_IDS.has(normalized);
}

/**
 * Resolve A–D Top-1 agreement without vacuous truth on missing evidence.
 * Exactly four non-empty, non-placeholder leader IDs are required; incomplete
 * or serialized-missing evidence is UNKNOWN.
 */
export function resolveUnanimousTop1(
  leaderIds: readonly (string | null | undefined)[],
): { gate: UnanimousTop1Gate; unanimousId?: string } {
  if (
    leaderIds.length !== ALL_RANKING_MODES.length ||
    leaderIds.some((id) => !isUsableLeaderId(id))
  ) {
    return { gate: "UNKNOWN" };
  }

  const unanimousId = leaderIds[0]!;
  const unanimous = leaderIds.every((id) => id === unanimousId);
  return {
    gate: unanimous ? true : false,
    unanimousId: unanimous ? unanimousId : undefined,
  };
}

function vaultRejected(reason: string, upstreamGaps: string[]): SelectionResult {
  return EMPTY_SELECTION(`Rank E has no eligible candidates: ${reason}`, [
    ...new Set([...upstreamGaps, `Rank E could not build a shortlist: ${reason}`]),
  ]);
}

interface VaultCandidateAssessment {
  market: Market;
  status: RankEVaultStatus;
}

export function rankVault(
  markets:        Market[],
  lam:            LambdaSet,
  homeName:       string,
  awayName:       string,
  confidenceMap?: Record<string, number>,
  opts?:          SelectOptions,
): SelectionResult {
  // Run the established modes independently on clones. Their final Top-1
  // agreement remains one of Vault's original qualification gates, but it is
  // not used as the candidate-pool boundary: doing so caps Rank E at one pick.
  // Gate 1 must use the same integrity-filtered A–D ranking results as the
  // A–D selectors. In particular, do not bypass the integrity filter here: a
  // probe that agrees on a suppressed market is not evidence of an A–D Top 1.
  // Response-level withholding is a separate boundary, not unanimity evidence.
  const probeOpts: SelectOptions = {
    ...opts,
    bypassVaultIntegrityFilter: false,
    allowVaultIntegrityFallback: false,
  };
  const probeLabel = currentDiagnosticLabel() ?? "rankVault";
  recordDiagnosticObservation("vault.input", {
    inputCount: markets.length,
    inputIds: markets.map((market) => market.id),
  });
  const resultA = withDiagnosticLabel(`${probeLabel}.A`, () =>
    rankClassic(cloneMarketsForRanking(markets), lam, homeName, awayName, confidenceMap, probeOpts));
  const resultB = withDiagnosticLabel(`${probeLabel}.B`, () =>
    rankNew(cloneMarketsForRanking(markets), lam, homeName, awayName, confidenceMap, probeOpts));
  const resultC = withDiagnosticLabel(`${probeLabel}.C`, () =>
    rankHybrid(cloneMarketsForRanking(markets), lam, homeName, awayName, confidenceMap, probeOpts));
  const resultD = withDiagnosticLabel(`${probeLabel}.D`, () =>
    rankConsensus(cloneMarketsForRanking(markets), lam, homeName, awayName, confidenceMap, probeOpts));
  const upstreamGaps = [...new Set([
    ...(resultA.gaps ?? []),
    ...(resultB.gaps ?? []),
    ...(resultC.gaps ?? []),
    ...(resultD.gaps ?? []),
  ])];

  const leaders = [
    { mode: "A", market: resultA.top1[0] },
    { mode: "B", market: resultB.top1[0] },
    { mode: "C", market: resultC.top1[0] },
    { mode: "D", market: resultD.top1[0] },
  ] as const;
  const leaderIds = leaders.map(({ market }) => market?.id);
  recordDiagnosticObservation("vault.leaders", {
    leaderIds,
    leaderIdTypes: leaderIds.map((id) => id === undefined ? "undefined" : id === null ? "null" : typeof id),
    leaders: leaders.map(({ mode, market }) => ({
      mode,
      id: market?.id,
      idType: market?.id === undefined ? "undefined" : typeof market?.id,
      name: market?.name,
      selection: market?.selection,
    })),
  });
  const { gate: unanimousTop1Gate, unanimousId } = resolveUnanimousTop1(leaderIds);

  const context = opts?.context ?? null;
  const eligibleMarkets = markets.filter((candidate) =>
    !candidate.rejected &&
    !isRankingExcluded(candidate) &&
    isVerifiable(candidate) &&
    Number.isFinite(candidate.hitRate) &&
    candidate.hitRate >= MIN_BACKFILL_CALIBRATION_HIT_RATE &&
    candidate.hitRate <= 1 &&
    !injurySeverityBlocksMarket(candidate, context, homeName, awayName) &&
    !isBlockedTeamSpecificUnder35Goals(candidate, homeName, awayName),
  );

  if (eligibleMarkets.length === 0) {
    return vaultRejected(
      "no non-rejected, verifiable market remains after the shared safety and calibration floors",
      upstreamGaps,
    );
  }

  const assessed: VaultCandidateAssessment[] = eligibleMarkets.map((candidate) => {
    // A missing leader makes the global gate UNKNOWN for every candidate;
    // otherwise only the actual common leader can pass this candidate gate.
    const candidateUnanimousTop1: UnanimousTop1Gate = unanimousTop1Gate === "UNKNOWN"
      ? "UNKNOWN"
      : unanimousTop1Gate === true && candidate.id === unanimousId;

    // Shared pure predicate (same evaluation the A–D feed filter uses).
    // Rank E's status keeps its original four-gate counting verbatim:
    // Gate 1 unanimity, Gate 2 λ divergence, Gate 3 quote+edge combined,
    // Gate 4 movement. UNKNOWN is not a boolean pass.
    const integrity = vaultIntegrityStatus(candidate, {
      lam,
      stats: opts?.stats ?? null,
      homeName,
      awayName,
      context,
      unanimousTop1: candidateUnanimousTop1,
    });
    const validModelRate = Number.isFinite(candidate.hitRate) && candidate.hitRate >= 0 && candidate.hitRate <= 1;
    const gatePasses = [
      candidateUnanimousTop1 === true,
      integrity.lambdaDivergence,
      integrity.valueEdge,
      integrity.favorableMovement,
    ];

    const failedGates: string[] = [];
    if (candidateUnanimousTop1 === "UNKNOWN") {
      failedGates.push("Rank A–D Top-1 evidence unavailable; unanimity not evaluated (UNKNOWN)");
    } else if (!candidateUnanimousTop1) {
      failedGates.push("not unanimous Rank A–D final Top 1");
    }
    if (!integrity.lambdaDivergence) {
      failedGates.push(
        `goal λ divergence not met (requires max > ${VAULT_DOMINANT_LAMBDA_MIN} and min < ${VAULT_OPPOSING_LAMBDA_MAX})`,
      );
    }
    if (!integrity.valueEdge) {
      failedGates.push(integrity.impliedProbability === null
        ? "no directly matched current bookmaker quote"
        : validModelRate
          ? `direct model edge is below ${(VAULT_MIN_VALUE_EDGE * 100).toFixed(0)} percentage points`
          : "model hit rate is invalid");
    }
    if (!integrity.favorableMovement) {
      failedGates.push("six-hour movement is missing or drifting against the selection");
    }

    const status: RankEVaultStatus = {
      qualified: gatePasses.every(Boolean),
      passedGates: gatePasses.filter(Boolean).length,
      totalGates: 4,
      unanimousTop1: integrity.unanimousTop1,
      lambdaDivergence: integrity.lambdaDivergence,
      valueEdge: integrity.valueEdge,
      favorableMovement: integrity.favorableMovement,
      failedGates,
      impliedProbability: integrity.impliedProbability,
      modelEdge: integrity.modelEdge,
    };
    return { market: candidate, status };
  });

  // Rank E is driven by its own Vault evidence across the full candidate pool:
  // strict qualifiers first, then the most original gates passed, then actual
  // direct-book edge and model probability. It does not union A–D Top-3 lists.
  const ranked = assessed.sort((a, b) => {
    if (a.status.qualified !== b.status.qualified) return a.status.qualified ? -1 : 1;
    const gateDelta = b.status.passedGates - a.status.passedGates;
    if (gateDelta !== 0) return gateDelta;
    const edgeA = a.status.modelEdge ?? Number.NEGATIVE_INFINITY;
    const edgeB = b.status.modelEdge ?? Number.NEGATIVE_INFINITY;
    const edgeDelta = edgeB - edgeA;
    if (Math.abs(edgeDelta) > 1e-9) return edgeDelta;
    const rateDelta = b.market.hitRate - a.market.hitRate;
    if (Math.abs(rateDelta) > 1e-9) return rateDelta;
    return a.market.id.localeCompare(b.market.id);
  });

  // Prefer one line per underlying stat while possible; if fewer than three
  // distinct verifiable stats are available, use the next-best eligible lines.
  const seenStats = new Set<string>();
  const diverse: VaultCandidateAssessment[] = [];
  const sameStatExtras: VaultCandidateAssessment[] = [];
  for (const candidate of ranked) {
    const key = statKey(candidate.market);
    if (seenStats.has(key)) sameStatExtras.push(candidate);
    else {
      seenStats.add(key);
      diverse.push(candidate);
    }
  }
  const shortlist = [...diverse, ...sameStatExtras].slice(0, VAULT_MAX_PICKS);
  const picks = shortlist.map(({ market, status }) => {
    const pick = cloneMarketForRanking(market);
    delete pick.compositeScore; // E is a protocol shortlist, not a weighted composite.
    pick.rankEStatus = status;
    pick.factors = {
      "Unanimous Rank A-D Top 1": status.unanimousTop1 === true ? 1 : 0,
      "Extreme λ divergence": status.lambdaDivergence ? 1 : 0,
      "Model edge ≥20 percentage points": status.valueEdge ? 1 : 0,
      "Odds not drifting against selection": status.favorableMovement ? 1 : 0,
    };
    return pick;
  });

  const qualifiedCount = shortlist.filter(({ status }) => status.qualified).length;
  const notes = shortlist.map(({ market, status }) => {
    const classification = status.qualified ? "Vault-qualified" : "provisional Vault candidate";
    const edgeText = status.modelEdge === null
      ? "direct value edge unavailable"
      : `direct value edge ${(status.modelEdge * 100).toFixed(1)} percentage points`;
    const failedText = status.failedGates.length ? `; failed: ${status.failedGates.join(", ")}` : "";
    return `${classification} ${market.id}: ${status.passedGates}/${status.totalGates} Vault gates passed; ${edgeText}; model hit rate ${(market.hitRate * 100).toFixed(1)}%${failedText}.`;
  });
  const provisionalGaps = shortlist.flatMap(({ market, status }) =>
    status.failedGates.map((reason) => `Rank E ${market.id}: ${reason}`),
  );
  if (shortlist.length < VAULT_MAX_PICKS) {
    provisionalGaps.push(`Rank E found only ${shortlist.length} eligible market(s); ${VAULT_MAX_PICKS} are requested.`);
  }

  const confidence = resultD.confidence
    ? {
        ...resultD.confidence,
        action: "full" as const,
        picksReturned: picks.length,
        summary: `Rank E returned ${picks.length} Vault shortlist candidate(s); ${qualifiedCount} passed all four Vault gates.`,
      }
    : undefined;

  return {
    top1: picks.slice(0, 1),
    top3: picks.slice(0, VAULT_MAX_PICKS),
    top5: picks.slice(0, VAULT_MAX_PICKS),
    top10: picks,
    gaps: [...new Set([...upstreamGaps, ...provisionalGaps])],
    rankingNotes: notes,
    weightLog: [
      "Rank E is a Vault shortlist over all eligible markets, not a weighted composite or an A–D Top-3 union.",
      "The original four gates remain the strict qualification test; a pick is Vault-qualified only when all four pass.",
      `Gate 1: require this market to be the same final Top-1 in A, B, C and D.`,
      `Gate 2: max(home λ, away λ) > ${VAULT_DOMINANT_LAMBDA_MIN} and min(home λ, away λ) < ${VAULT_OPPOSING_LAMBDA_MAX}.`,
      `Gate 3: raw model hit rate >= directly matched bookmaker implied probability + ${VAULT_MIN_VALUE_EDGE.toFixed(2)} (20 percentage points; no fair-odds fallback).`,
      "Gate 4: require six-hour movement data showing stable/shortening odds, or an explicitly zero move.",
      "When fewer than three candidates pass every gate, fill remaining slots by passed-gate count, direct odds edge, then model hit rate; mark each as provisional and show failed gates.",
      `Output cap: ${VAULT_MAX_PICKS} candidates.`,
    ],
    missingFactors: [...new Set([
      ...(resultA.missingFactors ?? []),
      ...(resultB.missingFactors ?? []),
      ...(resultC.missingFactors ?? []),
      ...(resultD.missingFactors ?? []),
    ])],
    confidence,
    confidenceLog: confidence ? [confidence.summary, ...confidence.reasons.map((reason) => `· ${reason}`)] : undefined,
  };
}

// ─── SAFEST LOCK — robust worst-case Top Pick (contract Option A) ─────────────
//
// The Top-10 list stays pure hit-rate (see top10ByHitRate / PR #339): no
// probability floor, no padding, no composite. The lock is a SEPARATE premium
// pick computed from the full eligible pool:
//
//   lockScore = g_empirical( min_{λ∈Λ} P_family(selection | λ) )
//
// where Λ is the captured REAL per-family λ disagreement (provider
// observation vs the model/prior value it blends into — never synthetic
// jitter; anti-fabrication stance honored) and g is the empirical backtest
// calibration (calibrateAgainstBacktest). Direction-aware worst case: the
// Over side is stressed down to λ(1−u), the Under side up to λ(1+u); Poisson
// families additionally take min vs the size-6 negative binomial (fat-tail
// guard — pure Poisson understates real count tails). Abstain when the best
// worst-case probability clears no bar: a weak pick is never forced into the
// crown slot.

/**
 * Abstention bar, applied to the WORST-CASE PRE-CALIBRATION probability
 * pWorst. 0.85 reuses MIN_CALIBRATION_HIT_RATE (calibration.ts): the
 * empirical map's own high-confidence floor — backtest buckets ≥0.85 claim
 * (0.85→0.75, 0.90→0.79, 0.95→0.83, 1.00→0.85 cap) all observe <0.85, and
 * g() clamps a 1.00 claim down to 0.85, so a *calibrated* ≥0.85 is
 * arithmetically unreachable. The bar therefore sits on pWorst and the card
 * DISPLAYS g(pWorst) as "SAFEST LOCK · calibrated [X.XX]" (flagged arithmetic
 * to the Visionary).
 */
export const LOCK_MIN_WORST_CASE_P = 0.85;

/**
 * Display λ map — the exact keys stored on EngineResult.lambdas (and on old
 * frozen captures). Both live and frozen lock derivations consume THIS map so
 * the two paths stay byte-identical.
 */
export function lambdaDisplayMap(lam: LambdaSet): Record<string, number> {
  return {
    "λ Home Goals":     round(lam.homeGoals, 2),
    "λ Away Goals":     round(lam.awayGoals, 2),
    "λ Home Corners":   round(lam.homeCorners, 2),
    "λ Away Corners":   round(lam.awayCorners, 2),
    "λ Home Cards":     round(lam.homeCards, 2),
    "λ Away Cards":     round(lam.awayCards, 2),
    "λ Home SOT":       round(lam.homeSot, 2),
    "λ Away SOT":       round(lam.awaySot, 2),
    "λ Total Shots":    round(lam.homeShots + lam.awayShots, 2),
    "λ Total Throw-ins": round(lam.homeThrowIns + lam.awayThrowIns, 2),
    "P(Red Card)":      round(lam.redCardProb, 3),
    "P(Penalty)":       round(lam.penaltyProb, 3),
  };
}

interface LockDerivation {
  familyKey: "goals" | "corners" | "cards" | "shots" | "sot";
  line:      number;
  lambda:    number;
  side:      "Over" | "Under";
  model:     "poisson" | "negbinom" | "betabinom";
  /** Beta-binomial trial count (corners); unused by the other models. */
  n:         number;
  unit:      string;
}

/**
 * Map an O/U market to its pricing family λ from the stored display map.
 * Returns null when the family/line has no stored λ (e.g. team shots, saves)
 * — those markets are simply not lock-eligible, identically live and frozen.
 */
function deriveLockInputs(
  m:         Market,
  display:   Record<string, number>,
  homeName:  string,
  awayName:  string,
): LockDerivation | null {
  if (!m.name.includes("O/U")) return null;
  const lineMatch = m.name.match(/O\/U\s+([\d.]+)/);
  if (!lineMatch) return null;
  const line = Number.parseFloat(lineMatch[1]);
  if (!Number.isFinite(line)) return null;
  const side = m.selection.startsWith("Over") ? "Over"
    : m.selection.startsWith("Under") ? "Under"
    : null;
  if (!side) return null;

  const num = (key: string): number | null => {
    const v = display[key];
    return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
  };
  const pair = (hKey: string, aKey: string): [number, number] | null => {
    const h = num(hKey); const a = num(aKey);
    return h !== null && a !== null ? [h, a] : null;
  };
  const sideOf = (pairVals: [number, number], isTotal: boolean, total: number): number | null =>
    isTotal ? total : m.name.startsWith(homeName) ? pairVals[0]
      : m.name.startsWith(awayName) ? pairVals[1] : null;

  if (m.family === "Goals") {
    const p = pair("λ Home Goals", "λ Away Goals");
    if (!p) return null;
    const isTotal = m.name.startsWith("Total Goals");
    const lambda = sideOf(p, isTotal, p[0] + p[1]);
    if (lambda === null) return null;
    return { familyKey: "goals", line, lambda, side, model: "poisson", n: 0, unit: "goals" };
  }
  if (m.family === "Corners") {
    const p = pair("λ Home Corners", "λ Away Corners");
    if (!p) return null;
    const isTotal = m.name.startsWith("Total Corners");
    const lambda = sideOf(p, isTotal, p[0] + p[1]);
    if (lambda === null) return null;
    // Matches the pricing in markets.ts: betaBinomOver(line, mean, 20) for
    // totals, 12 for team lines (conc defaults to 8).
    return { familyKey: "corners", line, lambda, side, model: "betabinom", n: isTotal ? 20 : 12, unit: "corners" };
  }
  if (m.family === "Yellow Cards") {
    const p = pair("λ Home Cards", "λ Away Cards");
    if (!p) return null;
    const isTotal = m.name.startsWith("Total Cards");
    const lambda = sideOf(p, isTotal, p[0] + p[1]);
    if (lambda === null) return null;
    return { familyKey: "cards", line, lambda, side, model: "negbinom", n: 0, unit: "cards" };
  }
  if (m.family === "Shots on Target") {
    const p = pair("λ Home SOT", "λ Away SOT");
    if (!p) return null;
    const isTotal = m.name.startsWith("Total SOT");
    const lambda = sideOf(p, isTotal, p[0] + p[1]);
    if (lambda === null) return null;
    // Shots on Target line boundaries: an incoming/frozen line outside its
    // selection's boundary is priced at the boundary (generated markets
    // already comply — see markets.buildSot). Total: Over floored at 7.5,
    // Under capped at 14.5. Team: Over floored at 5.5, Under capped at 5.5.
    const boundedLine = isTotal
      ? applySotTotalLineRules(line, side)
      : applyTeamSotLineRules(line, side);
    return { familyKey: "sot", line: boundedLine, lambda, side, model: "poisson", n: 0, unit: "shots on target" };
  }
  if (m.family === "Shots Towards Goal") {
    // Only the total carries a stored λ ("λ Total Shots"); team shots have no
    // published map entry, so they are not lock-eligible (kept uniform live
    // and frozen by construction).
    if (!m.name.startsWith("Total Shots")) return null;
    const lambda = num("λ Total Shots");
    if (lambda === null) return null;
    return { familyKey: "shots", line, lambda, side, model: "poisson", n: 0, unit: "shots" };
  }
  return null;
}

/** As-priced side probability for a family model at a given λ. */
function lockSideProbability(
  model:  LockDerivation["model"],
  line:   number,
  lambda: number,
  n:      number,
  side:   "Over" | "Under",
): number {
  if (model === "poisson") {
    return side === "Over" ? poissonOver(line, lambda) : poissonUnder(line, lambda);
  }
  if (model === "negbinom") {
    return side === "Over" ? negBinomOver(line, lambda) : negBinomUnder(line, lambda);
  }
  return side === "Over" ? betaBinomOver(line, lambda, n) : betaBinomUnder(line, lambda, n);
}

/**
 * min_{λ∈Λ} P(selection | λ): direction-aware worst case (Over stressed to
 * λ(1−u), Under to λ(1+u)) with the Poisson-family fat-tail guard.
 */
function lockWorstCaseProbability(d: LockDerivation, band: number): number {
  const u = clamp(band, 0, 0.5);
  const worstLambda = Math.max(0, d.side === "Over" ? d.lambda * (1 - u) : d.lambda * (1 + u));
  let p = lockSideProbability(d.model, d.line, worstLambda, d.n, d.side);
  if (d.model === "poisson") {
    const nb = lockSideProbability("negbinom", d.line, worstLambda, 6, d.side);
    p = Math.min(p, nb);
  }
  return p;
}

/** Predictive σ of the pricing family at λ (unit-comparable margin of safety). */
function lockSigma(model: LockDerivation["model"], lambda: number, n: number): number {
  if (model === "poisson")  return Math.sqrt(Math.max(lambda, 0));
  if (model === "negbinom") return Math.sqrt(lambda + (lambda * lambda) / 6);
  // Beta-Binomial closed form: α = p·conc, β = (1−p)·conc, conc = 8 (mirrors
  // stats.betaBinomOver's parameterization).
  const pMean = Math.min(0.98, Math.max(0.02, lambda / Math.max(n, 1)));
  const alpha = pMean * 8;
  const beta  = (1 - pMean) * 8;
  const sum   = alpha + beta;
  const variance = (n * alpha * beta * (sum + n)) / (sum * sum * (sum + 1));
  return Math.sqrt(Math.max(variance, 0));
}

/**
 * SAFEST LOCK derivation over the full eligible pool (not just the Top-10).
 * Returns null when every candidate's worst-case probability is below
 * LOCK_MIN_WORST_CASE_P (abstention) or no O/U market is derivable.
 *
 * @param lambdas stored display map ("λ Home Goals", …) — identical input
 *                live (lambdaDisplayMap(lam)) and frozen (stored payload).
 * @param top10   the SERVED Top-10, for the divergence rank only.
 */
export function selectTop1Lock(
  markets:   Market[],
  lambdas:   Record<string, number>,
  opts:      SelectOptions | undefined,
  top10:     Market[],
  homeName:  string,
  awayName:  string,
): SafestLock | null {
  const bandFor = (key: keyof NonNullable<SelectOptions["lambdaUncertainty"]>): number => {
    const b = opts?.lambdaUncertainty?.[key];
    return typeof b === "number" && Number.isFinite(b) ? clamp(b, 0, 0.5) : 0;
  };

  let best: { m: Market; d: LockDerivation; pWorst: number; band: number } | null = null;
  for (const m of markets) {
    // Sparse/stored rows (older payloads, test fixtures) may lack the full
    // Market shape — they are simply not lock-eligible.
    if (typeof m.name !== "string" || typeof m.family !== "string" || typeof m.selection !== "string") continue;
    if (m.rejected || isRankingExcluded(m) || !isVerifiable(m)) continue;
    if (typeof m.hitRate !== "number" || !Number.isFinite(m.hitRate)) continue;
    if (opts?.context && injurySeverityBlocksMarket(m, opts.context, homeName, awayName)) continue;
    if (isBlockedTeamSpecificUnder35Goals(m, homeName, awayName)) continue;

    const d = deriveLockInputs(m, lambdas, homeName, awayName);
    if (!d) continue;
    const band  = bandFor(d.familyKey);
    const pWorst = lockWorstCaseProbability(d, band);
    if (
      best === null ||
      pWorst > best.pWorst + 1e-12 ||
      (Math.abs(pWorst - best.pWorst) <= 1e-12 && m.id < best.m.id)
    ) {
      best = { m, d, pWorst, band };
    }
  }
  if (!best) return null;

  // Abstention: never crown a pick whose worst-case probability clears no bar.
  if (best.pWorst < LOCK_MIN_WORST_CASE_P) return null;

  const { m, d, pWorst, band } = best;
  const rankIdx = top10.findIndex((t) => t.id === m.id);
  const buffer = d.side === "Over" ? d.lambda - d.line : d.line - d.lambda;
  return {
    market:    m,
    rank:      rankIdx >= 0 ? rankIdx + 1 : null,
    buffer,
    sigma:     lockSigma(d.model, d.lambda, d.n),
    pModel:    m.hitRate,
    pWorst,
    calibrated: calibrateAgainstBacktest(pWorst),
    lambda:    d.lambda,
    line:      d.line,
    unit:      d.unit,
    band,
    model:     d.model,
  };
}
