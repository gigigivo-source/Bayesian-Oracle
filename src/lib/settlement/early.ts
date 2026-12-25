import type { FixtureLite } from "@/lib/espn";
import {
  getMarketDefinition,
  MARKET_REGISTRY,
  registryIdFromMarketId,
  resolveMarketDefinition,
  type MarketDefinition,
  type RegistryResult,
} from "@/lib/engine/registry";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";

/**
 * Live settlement is deliberately a separate, conservative path.
 *
 * A live score is not a final score. The functions in this module only emit a
 * terminal outcome when the observed cumulative value makes every possible
 * continuation produce that same outcome. In particular, they never call the
 * final-match evaluator with a partial score.
 */
export const EARLY_PROOF_KIND = "live-score-proof" as const;

export interface EarlyObservation {
  state: "in";
  homeScore: number;
  awayScore: number;
  source: string;
  observedAt: string;
}

export interface EarlyProof {
  kind: typeof EARLY_PROOF_KIND;
  registryId: string;
  registryFingerprint: string;
  source: string;
  observedAt: string;
  homeScore: number;
  awayScore: number;
  proof: string;
}

export interface EarlyPick extends Record<string, unknown> {
  name?: string;
  selection?: string;
  marketId?: string | null;
  outcome?: string;
  earlyProof?: EarlyProof;
}

export interface EarlyGradeResult {
  detail: unknown[];
  resolved: number;
  hits: number;
  misses: number;
  pending: number;
  /** Null when there are no decided HIT/MISS picks; the writer preserves the row value. */
  accuracy: number | null;
}

interface EarlyDecision {
  outcome: "HIT" | "MISS";
  registryId: string;
  proof: string;
}

interface LineDecision {
  direction: "over" | "under";
  line: number;
}

const TERMINAL_OUTCOMES = new Set(["HIT", "MISS", "PUSH", "VOID"]);
const ELIGIBLE_REGISTRY_IDS = new Set([
  "GOAL_TOT",
  "GOAL_T1",
  "GOAL_T2",
  "BTTS",
  "GK_CS1",
  "GK_CS2",
  "CLEAN_SHEET",
  // Reserved for registries that expose an explicit team-to-score market.
  // Unknown ids never fall through to a name match.
  "TEAM_SCORE1",
  "TEAM_SCORE2",
  "TEAM_TO_SCORE1",
  "TEAM_TO_SCORE2",
]);

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function normalise(value: string): string {
  return value
    .toLowerCase()
    .replace(/[–—]/g, "-")
    .replace(/[^a-z0-9+]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function registryResult(observation: EarlyObservation, homeName: string, awayName: string): RegistryResult {
  return {
    homeName,
    awayName,
    homeScore: observation.homeScore,
    awayScore: observation.awayScore,
  };
}

/**
 * A small deterministic fingerprint of the registry's dispatch contract.
 * It is stored with each early proof so a future operator can distinguish a
 * proof made by one registry from one made by another. Existing terminal
 * outcomes are never re-evaluated merely because this fingerprint changes.
 */
function fingerprintRegistry(): string {
  const material = MARKET_REGISTRY.map((definition) => [
    definition.id,
    definition.family,
    definition.requiredStats.join(","),
    definition.matcher.toString(),
    definition.evaluate.toString(),
  ].join(":")).join("|");
  let hash = 2166136261;
  for (let i = 0; i < material.length; i += 1) {
    hash ^= material.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `score-proof-v1:${(hash >>> 0).toString(16).padStart(8, "0")}`;
}

const REGISTRY_FINGERPRINT = fingerprintRegistry();

export function earlyRegistryFingerprint(): string {
  return REGISTRY_FINGERPRINT;
}

/** True for the five persisted settlement states, not for an unknown string. */
export function isTerminalPickOutcome(outcome: unknown): boolean {
  return typeof outcome === "string" && TERMINAL_OUTCOMES.has(outcome.toUpperCase());
}

/** Whether a stored pick carries the additive live-proof metadata. */
export function hasEarlyProof(pick: unknown): boolean {
  const value = record(pick);
  const proof = record(value?.earlyProof);
  return proof?.kind === EARLY_PROOF_KIND;
}

/**
 * Resolve a stored pick without allowing an unknown explicit id to silently
 * fall back to a different market. Legacy rows without an id use both their
 * stored name and selection through the registry matchers.
 */
function storedDefinition(
  pick: EarlyPick,
  observation: EarlyObservation,
  homeName: string,
  awayName: string,
): MarketDefinition | null {
  if (typeof pick.marketId === "string" && pick.marketId.trim()) {
    const definition = getMarketDefinition(registryIdFromMarketId(pick.marketId));
    if (!definition || typeof pick.name !== "string" || typeof pick.selection !== "string") return null;
    // An id is authoritative, but it must still describe the stored leg. If
    // a registry change repurposes an id or an old row has a mismatched name,
    // leave it pending instead of grading a different market by accident.
    try {
      return definition.matcher(
        pick.name,
        pick.selection,
        registryResult(observation, homeName, awayName),
      ) ? definition : null;
    } catch {
      return null;
    }
  }
  if (typeof pick.name !== "string" || typeof pick.selection !== "string") return null;
  return resolveMarketDefinition(
    { marketName: pick.name, selection: pick.selection },
    registryResult(observation, homeName, awayName),
  );
}

function parseLine(pick: EarlyPick): LineDecision | null {
  if (typeof pick.name !== "string" || typeof pick.selection !== "string") return null;
  const selection = pick.selection.match(/\b(over|under)\s*([0-9]+(?:\.[0-9]+)?)\b/i);
  if (!selection) return null;
  const line = Number(selection[2]);
  if (!Number.isFinite(line) || line < 0) return null;

  // If both the stored market and selection carry a line, disagreement is a
  // registry/data-drift signal, not something to resolve by guessing.
  const marketLine = pick.name.match(/(?:o\s*\/\s*u|over\s*\/\s*under)\s*([0-9]+(?:\.[0-9]+)?)/i);
  if (marketLine && Number(marketLine[1]) !== line) return null;
  return { direction: selection[1].toLowerCase() as "over" | "under", line };
}

function goalSide(
  definition: MarketDefinition,
  pick: EarlyPick,
  homeName: string,
  awayName: string,
): "total" | "home" | "away" | null {
  if (definition.id === "GOAL_TOT") return "total";
  if (definition.id === "GOAL_T1") return "home";
  if (definition.id === "GOAL_T2") return "away";
  if (typeof pick.name !== "string") return null;
  const name = normalise(pick.name);
  if (!name.includes("goals")) return null;
  if (name.startsWith("total goals")) return "total";

  const home = normalise(homeName);
  const away = normalise(awayName);
  const homePrefix = home ? `${home} goals` : "home goals";
  const awayPrefix = away ? `${away} goals` : "away goals";
  const homeMatch = name.startsWith(homePrefix) || name.startsWith("home goals");
  const awayMatch = name.startsWith(awayPrefix) || name.startsWith("away goals");
  if (homeMatch === awayMatch) return null;
  return homeMatch ? "home" : "away";
}

function cleanSheetSide(
  definition: MarketDefinition,
  pick: EarlyPick,
  homeName: string,
  awayName: string,
): "home" | "away" | null {
  if (definition.id === "GK_CS1") return "home";
  if (definition.id === "GK_CS2") return "away";
  if (typeof pick.name !== "string") return null;
  const name = normalise(pick.name);
  if (!name.includes("clean sheet")) return null;
  const home = normalise(homeName);
  const away = normalise(awayName);
  const homeMatch = (home && name.startsWith(home)) || name.startsWith("home ") || name.includes("home gk");
  const awayMatch = (away && name.startsWith(away)) || name.startsWith("away ") || name.includes("away gk");
  if (!homeMatch && !awayMatch) return null;
  if (homeMatch && awayMatch) return null;
  return homeMatch ? "home" : "away";
}

function yesNo(selection: unknown): "yes" | "no" | null {
  if (typeof selection !== "string") return null;
  const value = normalise(selection);
  if (value === "yes" || value === "btts yes" || value === "team to score yes") return "yes";
  if (value === "no" || value === "btts no" || value === "team to score no") return "no";
  return null;
}

/**
 * Prove one stored pick against one live observation. Null means pending.
 * Only score-derived, currently registered families are eligible; required
 * stats and timeline inputs disqualify a market automatically.
 */
export function proveEarlyOutcome(
  pick: EarlyPick,
  observation: EarlyObservation,
  homeName: string,
  awayName: string,
): EarlyDecision | null {
  if (observation.state !== "in") return null;
  if (!Number.isSafeInteger(observation.homeScore) || observation.homeScore < 0) return null;
  if (!Number.isSafeInteger(observation.awayScore) || observation.awayScore < 0) return null;

  const definition = storedDefinition(pick, observation, homeName, awayName);
  if (!definition || !ELIGIBLE_REGISTRY_IDS.has(definition.id)) return null;
  // This is the anti-stats guard: a name that merely looks like goals must not
  // bypass the registry's declared input contract after a registry change.
  if (definition.requiredStats.length > 0) return null;

  if (definition.id === "GOAL_TOT" || definition.id === "GOAL_T1" || definition.id === "GOAL_T2") {
    const side = goalSide(definition, pick, homeName, awayName);
    if (!side) return null;
    const line = parseLine(pick);
    if (!line) return null;
    const actual = side === "total"
      ? observation.homeScore + observation.awayScore
      : side === "home" ? observation.homeScore : observation.awayScore;
    // Future goals are non-negative. If actual is already strictly above the
    // line, Over is certain and Under is certain to lose. Equality is left
    // pending because an integer line can still produce a push.
    if (actual <= line.line) return null;
    const outcome = line.direction === "over" ? "HIT" : "MISS";
    return {
      outcome,
      registryId: definition.id,
      proof: `${side} goals=${actual}; line=${line.line}; final count cannot fall below the observed count`,
    };
  }

  if (definition.id === "BTTS") {
    const selection = yesNo(pick.selection);
    if (!selection) return null;
    // Until both sides have scored, either Yes or No can still change.
    if (observation.homeScore === 0 || observation.awayScore === 0) return null;
    return {
      outcome: selection === "yes" ? "HIT" : "MISS",
      registryId: definition.id,
      proof: `both teams have scored (${observation.homeScore}-${observation.awayScore})`,
    };
  }

  if (definition.id === "GK_CS1" || definition.id === "GK_CS2" || definition.id === "CLEAN_SHEET") {
    const side = cleanSheetSide(definition, pick, homeName, awayName);
    const selection = yesNo(pick.selection);
    if (!side || !selection) return null;
    const conceded = side === "home" ? observation.awayScore : observation.homeScore;
    // A clean sheet is only decidable early after a goal against it. At 0-0
    // (or with the opponent still at zero), either answer remains possible.
    if (conceded <= 0) return null;
    return {
      outcome: selection === "yes" ? "MISS" : "HIT",
      registryId: definition.id,
      proof: `${side} clean sheet conceded ${conceded} goal(s); the clean sheet is impossible`,
    };
  }

  // Explicit team-to-score definitions, when present in a future registry.
  const teamScoreSide = definition.id === "TEAM_SCORE1" || definition.id === "TEAM_TO_SCORE1"
    ? "home"
    : definition.id === "TEAM_SCORE2" || definition.id === "TEAM_TO_SCORE2"
      ? "away"
      : null;
  if (teamScoreSide) {
    const selection = yesNo(pick.selection);
    if (!selection) return null;
    const score = teamScoreSide === "home" ? observation.homeScore : observation.awayScore;
    if (score <= 0) return null;
    return {
      outcome: selection === "yes" ? "HIT" : "MISS",
      registryId: definition.id,
      proof: `${teamScoreSide} team has already scored (${score})`,
    };
  }

  return null;
}

/**
 * Grade only PENDING stored picks. Existing HIT/MISS/PUSH/VOID values and all
 * non-pick fields are retained byte-for-byte; the caller persists the returned
 * JSON with a whole-snapshot CAS guard.
 */
export function gradeEarlyPicks(
  detail: unknown,
  observation: EarlyObservation,
  homeName: string,
  awayName: string,
): EarlyGradeResult {
  if (!Array.isArray(detail)) {
    return { detail: [], resolved: 0, hits: 0, misses: 0, pending: 0, accuracy: null };
  }

  let resolved = 0;
  const graded = detail.map((value) => {
    const pick = record(value) as EarlyPick | null;
    if (!pick) return value;
    const previous = typeof pick.outcome === "string" ? pick.outcome.toUpperCase() : "PENDING";
    if (previous !== "PENDING" && previous !== "") return value;
    const decision = proveEarlyOutcome(pick, observation, homeName, awayName);
    if (!decision) return value;
    resolved += 1;
    const earlyProof: EarlyProof = {
      kind: EARLY_PROOF_KIND,
      registryId: decision.registryId,
      registryFingerprint: REGISTRY_FINGERPRINT,
      source: observation.source,
      observedAt: observation.observedAt,
      homeScore: observation.homeScore,
      awayScore: observation.awayScore,
      proof: decision.proof,
    };
    return { ...pick, outcome: decision.outcome, earlyProof };
  });

  let hits = 0;
  let misses = 0;
  let pending = 0;
  for (const value of graded) {
    const pick = record(value);
    const outcome = typeof pick?.outcome === "string" ? pick.outcome.toUpperCase() : "PENDING";
    if (outcome === "HIT") hits += 1;
    else if (outcome === "MISS") misses += 1;
    // Match the final reconciliation pass: PUSH/VOID are terminal refunds,
    // not unresolved picks. The read-only endpoint can expose those counts
    // separately without leaving the worker's pending queue permanently hot.
    if (outcome === "PENDING" || outcome === "") pending += 1;
  }
  const decided = hits + misses;
  return {
    detail: graded,
    resolved,
    hits,
    misses,
    pending,
    accuracy: decided > 0 ? hits / decided : null,
  };
}

/** Build a live observation only from a provider-normalised in-play fixture. */
export function earlyObservationFromFixture(
  fixture: FixtureLite,
  source = "espn-scoreboard",
  observedAt = new Date().toISOString(),
): EarlyObservation | null {
  if (!fixture || fixture.state !== "in" || !fixture.home || !fixture.away) return null;
  const homeScore = parseNonNegativeIntegerScore(fixture.home.score);
  const awayScore = parseNonNegativeIntegerScore(fixture.away.score);
  if (homeScore === null || awayScore === null) return null;
  return { state: "in", homeScore, awayScore, source, observedAt };
}
