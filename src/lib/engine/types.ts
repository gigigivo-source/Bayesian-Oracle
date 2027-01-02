import type { CanonicalMatchStats } from "../data/types";
import type { CorrectScoreGrid } from "./markets";

// ĞIGI GIVØ — Shared types

// ─── Primitive aliases ────────────────────────────────────────────────────────

export type Grade = "A" | "B" | "C" | "D" | "UNRATED";

/** Letter-grade alias used by UI badge components */
export type MarketGrade = Grade;

/** Pick outcome for post-match verification */
// Settlement grades every stored pick into one of five states: the engine's
// three plus the settlement-produced refund outcomes ("VOID" grace, "PUSH"
// refund) that already flow into persisted top10Detail rows.
export type PickOutcome = "HIT" | "MISS" | "PENDING" | "VOID" | "PUSH";

// ─── Prediction input ─────────────────────────────────────────────────────────

export interface PredictInput {
  auto:   boolean;
  match:  string;  // "TEAM vs TEAM"
  league: string;
  date:   string;  // YYYY-MM-DD
}

// ─── Locked match object ──────────────────────────────────────────────────────

export interface LockedMatchObject {
  homeTeam:              string;
  awayTeam:              string;
  venue:                 string;
  venueType:             "HOME" | "NEUTRAL";
  date:                  string;
  timeUtc:               string;
  tournamentStage:       string;
  refereeName:           string;
  weatherForecast:       string;
  keyInjuryFlags:        string[];
  dataCompletenessScore: number;  // 0..100
  fallbackMode:          boolean;
}

// ─── Market explanation (3-part rationale) ────────────────────────────────────

export interface PickExplanation {
  /** Why the market remains eligible; does not imply empirical calibration. */
  whyQualified:        string;
  /** E.g. "Arsenal xG 2.45 vs Coventry GA 1.67/90 yields λ=2.45 home goals expectation." */
  whySelectedForMatch: string;
  /** E.g. "In 98.4% of Poisson scenarios for λ=2.45, Arsenal scores at least 1 goal." */
  whyOutcomePossible:  string;
}

/** @alias for PickExplanation — kept for backward compatibility */
export type MarketExplanation = PickExplanation;

// ─── Market ───────────────────────────────────────────────────────────────────

export interface Market {
  id:                string;
  name:              string;
  family:            string;
  selection:         string;
  hitRate:           number;
  /** Unrounded MarketEngine probability for EV math; hitRate remains the display value. */
  rawHitRate?:       number;
  /** Legacy interval fields stay present but are null until empirically estimated. */
  ciLower:           number | null;
  ciUpper:           number | null;
  ciWidth:           number | null;
  uncertaintyStatus?: "not_empirically_calibrated" | "empirical";
  // Point-estimate fair odds are not bookmaker prices or interval bounds.
  fairOddsBest:      number | null;
  fairOddsWorst:     number | null;
  fairOdds?:         number;   // 1 / hitRate point estimate
  marketOdds?:       number;   // direct decimal bookmaker odds if available
  valueEdge?:        number;   // oracle prob − book implied prob
  kelly?:            number;   // fractional Kelly stake
  mqs:               number | null;
  grade:             Grade;
  confidence:        "HIGH" | "MEDIUM" | "LOW";
  disagreementIndex: number | null;
  rejected:          boolean;
  rejectReason?:     string;
  niche:             boolean;
  reason?:           string;          // summary rationale
  explanation?:      PickExplanation; // 3-part deep rationale
  outcome?:          PickOutcome;
  /**
   * NEW (additive) — 12-factor ranking breakdown for Top-10 picks: factor
   * display label → 0..1 score, containing only the factors whose real data
   * was available. Absent on picks that were never ranked (e.g. registry).
   */
  factors?:          Record<string, number>;
  /** NEW (additive) — weighted 0..1 composite of the available factors. */
  compositeScore?:   number;
  /** Rank E's Vault qualification status; absent on A–D and non-E markets. */
  rankEStatus?:      RankEVaultStatus;
  /**
   * Additive degradation markers for A–D statistical fallback picks. These
   * picks remain informational: they did not pass the strict Vault gate.
   */
  status?:           "PROVISIONAL";
  degraded?:         boolean;
  degradationReason?: string;
}

/**
 * Result of the A–D unanimity gate. `false` means complete evidence showed
 * disagreement; `"UNKNOWN"` means at least one A–D Top-1 is missing and the
 * gate cannot be evaluated. Neither value is a pass.
 */
export type UnanimousTop1Gate = boolean | "UNKNOWN";

/**
 * Rank E's per-market Vault assessment. `qualified` means all four original
 * Vault gates passed; provisional shortlist entries remain visibly unqualified.
 */
export interface RankEVaultStatus {
  qualified: boolean;
  passedGates: number;
  totalGates: number;
  unanimousTop1: UnanimousTop1Gate;
  lambdaDivergence: boolean;
  valueEdge: boolean;
  favorableMovement: boolean;
  failedGates: string[];
  /** Direct bookmaker implied probability, or null when no market-matched quote exists. */
  impliedProbability: number | null;
  /** Model hit rate minus directly matched implied probability, or null without a quote. */
  modelEdge: number | null;
}

/** @alias kept for backward compatibility */
export type MarketPick = Market;

/** Single top pick as surfaced to the UI / accumulator engine */
export interface EnginePick {
  name:        string;
  selection:   string;
  hitRate:     number;
  fairOdds:    number;
  valueEdge:   number;
  reason:      string;
  family:      string;
  confidence:  "HIGH" | "MEDIUM" | "LOW";
  outcome?:    PickOutcome;
}

// ─── Agent signal ─────────────────────────────────────────────────────────────

export interface AgentSignal {
  name:        string;
  weight:      number;
  description: string;
}

// ─── Match context ────────────────────────────────────────────────────────────

export interface MatchContextInsight {
  tactics:        string;
  importance:     string;
  playerMatchups: string;
  biasStatement:  string;
}

/** @alias kept for backward compatibility */
export type MatchContext = MatchContextInsight;

// ─── Team form stats ──────────────────────────────────────────────────────────

export interface FormGame {
  result:      "W" | "D" | "L";
  opponent:    string;
  scoreFor:    number;
  scoreAgainst: number;
  atVs:        string;
  date?:       string;
}

export interface TeamFormStats {
  teamId:   string;
  teamName: string;
  games:    FormGame[];
  gfAvg:    number;
  gaAvg:    number;
  points:   number;
}

// ─── Standings entry ──────────────────────────────────────────────────────────

export interface StandingsEntry {
  rank:           number;
  team:           string;
  teamLogo:       string | null;
  played:         number;
  won:            number;
  drawn:          number;
  lost:           number;
  goalsFor:       number;
  goalsAgainst:   number;
  goalDifference: number;
  points:         number;
  form:           string;
}

// ─── Odds info ────────────────────────────────────────────────────────────────

/** Re-exported from espn.ts for convenience — single source of truth */
export type { OddsInfo } from "../espn";

// ─── Engine context ───────────────────────────────────────────────────────────

/** Runtime context injected into the oracle during a single prediction run */
export interface EngineContext {
  leagueSlug:    string;
  leagueName:    string;
  matchDate:     string;
  venueType:     "HOME" | "NEUTRAL";
  neutralSite:   boolean;
  isFriendly:    boolean;
  isKnockout:    boolean;
  completeness:  number;   // 0..100
}

// ─── Predict result ───────────────────────────────────────────────────────────

/** Lightweight result returned by quick-predict endpoints */
export interface PredictResult {
  match:         string;
  league:        string;
  date:          string;
  homeTeam:      string;
  awayTeam:      string;
  top1:          EnginePick | null;
  top3:          EnginePick[];
  top10:         EnginePick[];
  totalMarkets:  number;
  completeness:  number;
  generatedAt:   string;
}

// ─── Deep stats vector ────────────────────────────────────────────────────────

export type DeepStatsField =
  | "xg"
  | "xga"
  | "shots"
  | "goalsFor"
  | "goalsAgainst"
  | "shotsOnTarget"
  | "corners"
  | "cards"
  | "fouls"
  | "possession";

export type DeepStatsFieldBasis =
  | "provider_stat"
  | "historical_average"
  | "team_form"
  | "market_derived"
  | "shot_proxy"
  | "model_estimate";

export interface DeepStatsFieldProvenance {
  basis: DeepStatsFieldBasis;
  sourceNames: string[];
  sampleSize: number | null;
  note: string;
}

export type OracleStatsFieldStatus =
  | "unresolved"
  | "observed"
  | "conflicting"
  | "exhausted"
  | "deferred";

export interface OracleStatsLookupProvenance {
  status: "complete" | "partial" | "deferred" | "exhausted" | "not-requested";
  reason: string | null;
  sourcesAttempted: string[];
  sourcesContributed: string[];
  fieldStatuses: Partial<Record<string, OracleStatsFieldStatus>>;
  fieldPendingSources?: Partial<Record<string, string[]>>;
  fieldReasons?: Partial<Record<string, string>>;
  fromCache?: boolean;
}

export interface TeamProfileLookupProvenance {
  status: "complete" | "partial" | "deferred" | "exhausted" | "not-requested";
  reason: string | null;
  /** Per-team result of the bounded profile lookup; deferred is never N/A. */
  teams: {
    home: "available" | "exhausted" | "deferred" | "not-requested";
    away: "available" | "exhausted" | "deferred" | "not-requested";
  };
  totalShots: {
    home: "available" | "exhausted" | "deferred" | "not-requested";
    away: "available" | "exhausted" | "deferred" | "not-requested";
  };
  sourcesContributed: string[];
}

export interface DeepStatsProvenance {
  /** Per-side basis for the model values shown in the Deep Statistics panel. */
  fields: {
    home: Partial<Record<DeepStatsField, DeepStatsFieldProvenance>>;
    away: Partial<Record<DeepStatsField, DeepStatsFieldProvenance>>;
  };
  /** Lifecycle for ESPN-derived team profiles, separate from canonical stats. */
  teamProfileLookup?: TeamProfileLookupProvenance;
  /** Source-backed advanced inputs; derived xG proxies do not count as xG. */
  advancedEvidence: {
    home: { xg: boolean; xga: boolean; shots: boolean };
    away: { xg: boolean; xga: boolean; shots: boolean };
    minimumPerTeam: number;
    requiredTotal: number;
    observedTotal: number;
    qualified: boolean;
    missing: string[];
  };
  hasUsableEvidence: boolean;
  dataQuality: "Real" | "Mixed" | "Synthetic";
  status: "qualified" | "rank-only" | "pending" | "no-data";
  reason: string | null;
  statsLookup?: OracleStatsLookupProvenance;
}

export interface DeepStatsVector {
  homeXg:             number;
  awayXg:             number;
  /** Observed provider xGA when supplied; absent means no sourced xGA value. */
  homeXga?:           number | null;
  awayXga?:           number | null;
  /** Historical total-shots means; absent when no source samples exist. */
  homeShotsAvg?:      number | null;
  awayShotsAvg?:      number | null;
  matchContext?:      MatchContextInsight;
  homeGfAvg:          number;
  homeGaAvg:          number;
  awayGfAvg:          number;
  awayGaAvg:          number;
  homeSotAvg:         number;
  awaySotAvg:         number;
  homeCornersAvg:     number;
  awayCornersAvg:     number;
  homeCardsAvg:       number;
  awayCardsAvg:       number;
  homeFoulsAvg:       number;
  awayFoulsAvg:       number;
  homePossessionPct:  number;
  awayPossessionPct:  number;
  marketHomeProb:     number | null;
  marketDrawProb:     number | null;
  marketAwayProb:     number | null;
  /** Actual providers/feeds that contributed inputs; model components are not listed as data sources. */
  sources:            Array<{ name: string; trust?: number; coverage: string }>;
  /** Exact canonical field lineage retained for the UI's per-field source labels. */
  metadata?:          Pick<CanonicalMatchStats["metadata"], "fieldSources" | "fieldMeasurementBasis" | "fieldSampleSizes">;
  /** Basis and availability of real inputs used for the displayed model outputs. */
  provenance?:        DeepStatsProvenance;
}

/** @deprecated — DataSource now inlined in DeepStatsVector.sources */
export interface DataSource { name: string; trust?: number; coverage: string; }

/**
 * Real per-family λ disagreement captured at engine build time: the relative
 * spread |model − provider| / max between the provider observation (canonical
 * xG, mesh profile means) and the model/prior value the λ blends it into.
 * Never synthetic jitter (anti-fabrication stance): an absent second source
 * records 0 — no measurable disagreement, not invented uncertainty.
 */
export type LambdaUncertaintyBand = Partial<
  Record<"goals" | "corners" | "cards" | "shots" | "sot", number>
>;

/**
 * SAFEST LOCK — the robust worst-case Top Pick (contract Option A: the Top-10
 * list stays pure hit-rate; this is a separate premium card).
 *
 * lockScore = g_empirical(min_{λ∈Λ} P_family(selection | λ)) where Λ is the
 * captured real-disagreement band and g is the empirical backtest calibration.
 * `pWorst` is the robust score input (pre-calibration), `calibrated` the
 * displayed value. Fields are derived from the stored λ + markets (response
 * only) so live and frozen snapshots stay byte-identical.
 */
export interface SafestLock {
  market:            Market;
  /** 1-based position in the served Top-10, null when outside it. */
  rank:              number | null;
  /** Native-unit headroom of the selected side: λ−line (Over) / line−λ (Under). */
  buffer:            number;
  /** Predictive σ of the pricing family at λ (Poisson √λ · NB √(λ+λ²/6) · Beta-Binomial). */
  sigma:             number;
  /** Point-estimate probability of the selected side (as priced). */
  pModel:            number;
  /** min P over the λ band (worst case) — the robust score input. */
  pWorst:            number;
  /** g(pWorst) via calibrateAgainstBacktest — the displayed calibrated score. */
  calibrated:        number;
  lambda:            number;
  line:              number;
  unit:              string;
  /** Relative λ band applied (0 = no second source recorded for this capture). */
  band:              number;
  model:             "poisson" | "negbinom" | "betabinom";
}

// ─── Full engine result ───────────────────────────────────────────────────────

export interface EngineResult {
  match:             LockedMatchObject;
  input:             PredictInput;
  lambdas:           Record<string, number>;
  /**
   * Real per-family λ disagreement band captured with this result (0/absent =
   * no second source recorded). Stored on new captures; frozen responses
   * re-derive the lock from the stored λ either way.
   */
  lambdaUncertainty?: LambdaUncertaintyBand;
  /**
   * SAFEST LOCK (modes A–D): robust worst-case Top Pick derived from the
   * full eligible market pool. null/absent = abstained (no market cleared the
   * worst-case bar) or Vault mode (rank E keeps its own card).
   */
  lock?:             SafestLock | null;
  /**
   * Dixon–Coles corrected 1X2 + Correct Score grid the score-dependent
   * markets were priced from (see `buildCorrectScoreGrid`). Optional for
   * back-compat with stored results produced before the correction landed.
   */
  scoreGrid?:        CorrectScoreGrid;
  deepStats?:        DeepStatsVector;
  agents:            AgentSignal[];
  markets:           Market[];
  top1:              Market[];
  top3:              Market[];
  top5:              Market[];
  top10:             Market[];
  /** Informational candidates from partial evidence; never a betting-qualified Top Pick tier. */
  rankOnlyMarkets?:  Market[];
  safeMode:          Market[];
  ultraSafe:         Market[];
  rejected:          Market[];
  familyCounts:      Record<string, number>;
  totalMarkets:      number;
  qualifiedMarkets:  number;
  calibrationNotes:  string[];
  generatedAt:       string;
  hitCount?:         number;
  evaluatedCount?:   number;
}

/** @deprecated */
export interface VerificationResult {
  pick:    Market;
  outcome: PickOutcome;
  reason?: string;
}
