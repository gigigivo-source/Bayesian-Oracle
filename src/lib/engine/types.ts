import type { StatsFieldSources } from "../data/aggregator";
import type { CanonicalFixtureFieldStates } from "../data/oracleContract";
import type { CorrectScoreGrid } from "./markets";

// ĞIGI GIVØ — Shared types

// ─── Primitive aliases ────────────────────────────────────────────────────────

export type Grade = "A" | "B" | "C" | "D";

/** Letter-grade alias used by UI badge components */
export type MarketGrade = Grade;

/** Pick outcome for post-match verification */
export type PickOutcome = "HIT" | "MISS" | "PENDING";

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
  /**
   * REAL evidence behind the model inputs — the only inputs the market
   * confidence interval and quality score are allowed to use.
   *
   *   evidenceSamples  — matches actually observed (mesh/boxscore spread
   *                      samples or ESPN form games). 0 = unknown.
   *   evidenceCoverage — 0..1 fraction of the model's real input slots that
   *                      were filled (form, odds, H2H, lineups, formations,
   *                      per-team stat profiles, real xG).
   *
   * Both are computed by `buildRealLambdas` from data that was fetched; they
   * are never derived from `dataCompletenessScore` or a hash.
   */
  evidenceSamples?:      number;
  evidenceCoverage?:     number;
}

// ─── Market explanation (3-part rationale) ────────────────────────────────────

export interface PickExplanation {
  /** E.g. "Passed Poisson validation, DI 2.1% < 5%, MQS 9.4/10, Wilson CI [96.2%–99.1%]" */
  whyQualified:        string;
  /** E.g. "Arsenal xG 2.45 vs Coventry GA 1.67/90 yields λ=2.45 home goals expectation." */
  whySelectedForMatch: string;
  /** E.g. "In 98.4% of Poisson scenarios for λ=2.45, Arsenal scores at least 1 goal." */
  whyOutcomePossible:  string;
}

/** @alias for PickExplanation — kept for backward compatibility */
export type MarketExplanation = PickExplanation;

export type AdvancedMetricKey =
  | "team_xG"
  | "team_xGA"
  | "shots_on_target"
  | "goals"
  | "shots"
  | "form";

export interface AdvancedMetricEvidence {
  metric: AdvancedMetricKey;
  status: "observed" | "unavailable";
  sources: string[];
}

export interface AdvancedMetricQualification {
  required: number;
  observedCount: number;
  qualifies: boolean;
  metrics: AdvancedMetricEvidence[];
  reason: string;
}

export type PredictionQualificationStatus = "betting-qualified" | "rank-only" | "no-data";

export interface PredictionQualification {
  status: PredictionQualificationStatus;
  reason: string;
  advancedMetrics: AdvancedMetricQualification;
}

export interface MarketInputEvidence {
  /** Provenance of the lambda inputs that allowed this market to be built. */
  status: "observed" | "form-derived" | "unavailable";
  lambdaFields: string[];
  sources: string[];
}

export interface MarketQualification {
  status: Exclude<PredictionQualificationStatus, "no-data">;
  reason: string;
}

// ─── Market ───────────────────────────────────────────────────────────────────

export interface Market {
  id:                string;
  name:              string;
  family:            string;
  selection:         string;
  hitRate:           number;
  ciLower:           number;
  ciUpper:           number;
  ciWidth:           number;
  // Odds — both old and new fields kept so all callers work
  fairOddsBest:      number;   // 1 / ciUpper (best-case odds)
  fairOddsWorst:     number;   // 1 / ciLower (worst-case odds)
  fairOdds?:         number;   // 1 / hitRate (legacy point estimate)
  marketOdds?:       number;   // actual decimal bookmaker price, when a feed serves it
  marketOddsSource?: string;   // provider that supplied the attached price
  marketOddsBookmaker?: string; // sportsbook name when the source reports it
  valueEdge?:        number;   // oracle prob − raw bookmaker implied probability
  kelly?:            number;   // fractional Kelly stake (capped at 25%)
  mqs:               number;   // market quality score 0..10
  grade:             Grade;
  confidence:        "HIGH" | "MEDIUM" | "LOW";
  disagreementIndex: number;
  rejected:          boolean;
  rejectReason?:     string;
  /** Real/form-derived lambda lineage for evidence-backed rank-only output. */
  inputEvidence?:    MarketInputEvidence;
  /** Per-pick status; rejected markets remain rejected even when rank-only. */
  qualification?:    MarketQualification;
  /** Whether the market can be settled from the available result feed; set on fallback/rank-only picks. */
  verifiable?:       boolean;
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
}

/** @alias kept for backward compatibility */
export type MarketPick = Market;

/** Odds-provider trace; skipped, missing, and failed feeds remain distinguishable. */
export interface MarketOddsAttempt {
  source: string;
  status: "used" | "no-data" | "skipped" | "error";
  detail: string;
}

/** Sanitized per-source attempt from the canonical stats aggregator. */
export interface StatisticalSourceAttempt {
  source: string;
  status: "ok" | "unavailable" | "cooldown" | "empty" | "error";
  fields: number;
  detail?: string;
  reason?: string;
}

/** Fields supplied by the legacy match-context source mesh. */
export type ContextDataField =
  | "formHome" | "formAway" | "h2h" | "homeXG" | "awayXG"
  | "homeAvgGoalsLast5" | "awayAvgGoalsLast5"
  | "leagueTablePositionHome" | "leagueTablePositionAway"
  | "injuriesHome" | "injuriesAway" | "oddsMovement"
  | "homeFormation" | "awayFormation";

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

export type LambdaEvidenceStatus = "observed" | "form-derived" | "insufficient_data";

/** Provenance for one expected-rate input. `insufficient_data` values are null. */
export interface LambdaStatusDetail {
  status: LambdaEvidenceStatus;
  reason: string;
  source?: string;
  samples?: number;
}

/** A market family or sub-family withheld because one or more required rates are unavailable. */
export interface OmittedMarketFamily {
  /** Registry family name, e.g. "Goals" or "Goalkeeper". */
  family: string;
  /** Optional independent market group within a registry family. */
  marketGroup?: string;
  status: "insufficient_data";
  missingLambdas: string[];
  reason: string;
}

export type DeepStatsValueKey =
  | "homeXg" | "awayXg"
  | "homeXga" | "awayXga"
  | "homeGfAvg" | "homeGaAvg" | "awayGfAvg" | "awayGaAvg"
  | "homeShotsAvg" | "awayShotsAvg"
  | "homeSotAvg" | "awaySotAvg"
  | "homeCornersAvg" | "awayCornersAvg"
  | "homeCardsAvg" | "awayCardsAvg"
  | "homeFoulsAvg" | "awayFoulsAvg"
  | "homePossessionPct" | "awayPossessionPct";

/** Exact lineage for a scalar shown in the deep-stat dashboard. */
export interface DeepStatsProvenance {
  source: string;
  samples?: number;
  basis?: "reported-stat" | "team-form" | "team-average" | "profile-mean" | "market-odds";
  /** Explicit method for fields (such as shots on target) outside canonical lifecycle. */
  fetchMethod?: "rest_api" | "python_scraper" | "local_dataset";
}

export interface DeepStatsVector {
  /** Per-displayed-value lineage; absent means the source was not reported. */
  provenance?: Partial<Record<DeepStatsValueKey, DeepStatsProvenance>>;
  /** Provider for the optional de-vigged 1X2 probability row. */
  marketOddsSource?: string | null;
  homeXg:             number | null;
  awayXg:             number | null;
  homeXga:            number | null;
  awayXga:            number | null;
  matchContext?:      MatchContextInsight;
  homeGfAvg:          number | null;
  homeGaAvg:          number | null;
  awayGfAvg:          number | null;
  awayGaAvg:          number | null;
  /** Optional for compatibility with cached legacy Oracle results. */
  homeShotsAvg?:      number | null;
  awayShotsAvg?:      number | null;
  homeSotAvg:         number | null;
  awaySotAvg:         number | null;
  homeCornersAvg:     number | null;
  awayCornersAvg:     number | null;
  homeCardsAvg:       number | null;
  awayCardsAvg:       number | null;
  homeFoulsAvg:       number | null;
  awayFoulsAvg:       number | null;
  homePossessionPct:  number | null;
  awayPossessionPct:  number | null;
  marketHomeProb:     number | null;
  marketDrawProb:     number | null;
  marketAwayProb:     number | null;
  sources:            Array<{ name: string; trust?: number | null; coverage: string }>;
}

/** @deprecated — DataSource now inlined in DeepStatsVector.sources */
export interface DataSource { name: string; trust?: number | null; coverage: string; }

// ─── Full engine result ───────────────────────────────────────────────────────

export interface EngineResult {
  match:             LockedMatchObject;
  input:             PredictInput;
  lambdas:           Record<string, number | null>;
  /** Real-data provenance keyed by the displayed lambda label. */
  lambdaStatuses?:   Record<string, LambdaStatusDetail>;
  /** Families/sub-families withheld because their required real lambdas are unavailable. */
  omittedMarketFamilies?: OmittedMarketFamily[];
  /**
   * Dixon–Coles corrected 1X2 + Correct Score grid the score-dependent
   * markets were priced from (see `buildCorrectScoreGrid`). Optional for
   * back-compat with stored results produced before the correction landed.
   */
  scoreGrid?:        CorrectScoreGrid;
  deepStats?:        DeepStatsVector;
  agents:            AgentSignal[];
  markets:           Market[];
  /** Per-provider current odds status for the live Oracle path (when requested). */
  marketOddsAttempts?: MarketOddsAttempt[];
  /** Exact source attribution for each canonical home/away stat field. */
  fieldSources?: StatsFieldSources;
  /** Field-level observed/conflicting/exhausted/deferred states from Universal Ask. */
  statsFieldLifecycle?: CanonicalFixtureFieldStates;
  /** Exact provider attribution for legacy context fields, retaining home/away distinctions. */
  contextFieldSources?: Partial<Record<ContextDataField, string>>;
  /** Effective source order used by this legacy Oracle stats fetch. */
  statsSourcePriority?: string[];
  /** Sanitized source statuses; request URLs/headers are intentionally omitted. */
  statsSourceAttempts?: StatisticalSourceAttempt[];
  /** True when the aggregator reused a cached merge and made no provider calls. */
  statsSourceCacheHit?: boolean;
  top1:              Market[];
  top3:              Market[];
  top5:              Market[];
  top10:             Market[];
  /** Legacy unrestricted registry fallback or the no-usable-evidence sentinel; neither is betting approval. */
  registryFallback?: boolean;
  /** The selector returned an evidence-backed ranking that is explicitly rank-only. */
  rankOnlyRanking?:  boolean;
  /** Explicit no-data state; no registry entries were fabricated or surfaced. */
  noUsableEvidence?: boolean;
  /** Match/pick qualification summary returned alongside every ranking mode. */
  qualification?:    PredictionQualification;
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
