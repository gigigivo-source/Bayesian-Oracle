// ĞIGI GIVØ — MARKET REGISTRY: the single source of truth for HIT/MISS/VOID.
//
// Every market the prediction generator (MarketEngine) can produce MUST have
// an entry here, and every settlement path (cron settlement, live post-match
// evaluation, slip verification) dispatches through this registry instead of
// keeping its own name-regex cascade. The invariant this module enforces:
//
//   no market can be captured if it cannot be settled.
//
// Contract of an entry:
//   · id            — the generator's stable id prefix (or full stable id, for
//                     the consecutive-goal markets that override their id).
//   · matcher       — resolves legs that carry only name + selection (every
//                     stored capture before marketId existed, and the oracle
//                     builder's names where they share a family).
//   · requiredStats — the declared inputs beyond the final score; the parity
//                     test supplies ONLY these, so an evaluate() that reads an
//                     undeclared input fails the build.
//   · evaluate      — the one kernel deciding won / lost / void / pending
//                     (PUSH = void + push flag; data-unavailability = void +
//                     reason "no-data" once the settlement grace elapsed).
//
// The final score alone never guesses a stat-backed outcome: a stat that is
// absent stays pending inside the 24h grace window and voids after it.

import type { CanonicalMatchStats, TeamStats } from "../data/types";

// ─── Outcome ──────────────────────────────────────────────────────────────────

export type RegistryOutcome = "won" | "lost" | "void" | "pending";

/** Result of one registry evaluation — the settlement vocabulary. */
export interface RegistryEvaluation {
  outcome: RegistryOutcome;
  /** True when a "void" is a PUSH (the line landed exactly / dead heat). */
  push: boolean;
  /** Present on data-unavailability voids — the "VOID (no stats)" label. */
  reason?: "no-data";
}

// ─── Inputs ───────────────────────────────────────────────────────────────────

/** One real goal event with its match minute (stoppage time folded in). */
export interface GoalEvent {
  team: "home" | "away";
  minute: number;
}

/** Per-side stat values. null = no source ever provided the stat. */
export interface SideStats {
  corners: number | null;
  yellowCards: number | null;
  redCards: number | null;
  shots: number | null;
  shotsOnTarget: number | null;
  fouls: number | null;
  offsides: number | null;
  saves: number | null;
  throwIns: number | null;
  goalKicks: number | null;
  possession: number | null;
  penalties: number | null;
  interceptions: number | null;
  dribbles: number | null;
  aerials: number | null;
  /** First-half goals scored by this side (1H/2H O/U lines). */
  halfGoals: number | null;
}

export interface RegistryStats {
  home: SideStats;
  away: SideStats;
}

/** The match facts every evaluation can rely on. */
export interface RegistryResult {
  homeName: string;
  awayName: string;
  homeScore: number;
  awayScore: number;
  /** Real goal timestamps — consecutive/GBH markets; absent = not captured. */
  goals?: GoalEvent[];
  /** Halftime score when a source published it (1H/2H lines). */
  halftime?: { home: number; away: number } | null;
}

/** Declared inputs an entry needs beyond the final score. */
export type RegistryStatKey = keyof SideStats;
export type RegistryInput = RegistryStatKey | "goalEvents";

export interface RegistryEvalContext {
  marketName: string;
  selection: string;
  /** Stable registry id when the caller has it (new captures). */
  marketId?: string | null;
  /** Settlement grace window elapsed — lets entries void missing data. */
  graceElapsed: boolean;
}

export interface MarketDefinition {
  id: string;
  family: string;
  requiredStats: readonly RegistryInput[];
  /** Name+selection resolution for legs without a marketId. */
  matcher: (market: string, selection: string, result: RegistryResult) => boolean;
  /** The single HIT/MISS/VOID kernel for this market. */
  evaluate(stats: RegistryStats | null, result: RegistryResult, ctx: RegistryEvalContext): RegistryEvaluation;
}

// ─── Shared kernels (ported verbatim from the former settlement cascade) ──────

const PENDING: RegistryEvaluation = { outcome: "pending", push: false };

function noData(graceElapsed: boolean): RegistryEvaluation {
  return graceElapsed
    ? { outcome: "void", push: false, reason: "no-data" }
    : PENDING;
}

function normalise(value: string): string {
  return value.toLowerCase().replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();
}

function lineFrom(market: string, selection: string): number | null {
  const directional = selection.match(/\b(?:over|under)\s*([0-9]+(?:\.[0-9]+)?)/i);
  const marketLine = market.match(/(?:o\s*\/\s*u|over\s*\/\s*under|goals?|corners?|cards?)\s*([0-9]+(?:\.[0-9]+)?)/i);
  const raw = directional?.[1] ?? marketLine?.[1];
  return raw === undefined ? null : Number(raw);
}

function compareLine(actual: number, line: number, over: boolean): RegistryEvaluation {
  if (actual === line) return { outcome: "void", push: true }; // line hit exactly — a PUSH
  return {
    outcome: over ? (actual > line ? "won" : "lost") : actual < line ? "won" : "lost",
    push: false,
  };
}

function sumOrNull(a: number | null, b: number | null): number | null {
  if (a === null && b === null) return null;
  return (a ?? 0) + (b ?? 0);
}

function isOverSelection(selection: string): boolean {
  return selection.startsWith("over") || /\bover\b/.test(selection);
}

function isUnderSelection(selection: string): boolean {
  return selection.startsWith("under") || /\bunder\b/.test(selection);
}

/** Shared O/U decision used by score lines and stat lines alike. */
function ouDecision(actual: number, market: string, selection: string): RegistryEvaluation {
  const line = lineFrom(market, selection);
  const sel = normalise(selection);
  const over = isOverSelection(sel);
  const under = isUnderSelection(sel);
  if (line === null || (!over && !under)) return PENDING;
  return compareLine(actual, line, over);
}

// ─── Consecutive-goals kernels (real goal timestamps, never score guesses) ───

function hasRunForTeam(goals: GoalEvent[], team: "home" | "away", k: number): boolean {
  const ordered = [...goals].sort((a, b) => a.minute - b.minute);
  let run = 0;
  for (const g of ordered) {
    run = g.team === team ? run + 1 : 0;
    if (run >= k) return true;
  }
  return false;
}

function hasRunForEither(goals: GoalEvent[], k: number): boolean {
  const ordered = [...goals].sort((a, b) => a.minute - b.minute);
  let run = 0;
  let last: GoalEvent["team"] | null = null;
  for (const g of ordered) {
    run = g.team === last ? run + 1 : 1;
    last = g.team;
    if (run >= k) return true;
  }
  return false;
}

/** Run length from the market name: "3+ Consecutive…" / "…(3 in a row)" → 3. */
function runLengthFromMarket(rawMarket: string): number {
  const inRow = rawMarket.match(/(\d+)\s*in a row/i);
  if (inRow) return Math.max(2, Number(inRow[1]));
  const plus = rawMarket.match(/(\d+)\s*\+?\s*consecutive/i);
  if (plus) return Math.max(2, Number(plus[1]));
  return 3;
}

function isNoSelection(selection: string): boolean {
  return /(^|\b)no(\b|$)/.test(selection);
}

/** Resolve a consecutive-goals leg from the real goal sequence. */
function consecutiveEvaluation(result: RegistryResult, ctx: RegistryEvalContext): RegistryEvaluation {
  const market = normalise(ctx.marketName);
  const selection = normalise(ctx.selection);
  const home = normalise(result.homeName);
  const away = normalise(result.awayName);
  const k = runLengthFromMarket(ctx.marketName);

  // No goal-event feed yet: hold for late-arriving data inside the grace
  // window, then return the stake (never guess the sequence from the score).
  if (!result.goals) return noData(ctx.graceElapsed);
  if (result.goals.length === 0) {
    // A goalless match has no run of k in a row — "No" always wins.
    return { outcome: isNoSelection(selection) ? "won" : "lost", push: false };
  }

  let target: "home" | "away" | "either";
  if (market.includes(home) && !market.includes(away)) target = "home";
  else if (market.includes(away) && !market.includes(home)) target = "away";
  else target = "either";

  const happened = target === "either"
    ? hasRunForEither(result.goals, k)
    : hasRunForTeam(result.goals, target, k);

  return {
    outcome: isNoSelection(selection)
      ? happened ? "lost" : "won"
      : happened ? "won" : "lost",
    push: false,
  };
}

// ─── Score-side resolution (1X2 / Double Chance / DNB selections) ─────────────

/**
 * Resolve a classic scoreline selection against the final score. Handles the
 * generator's sideA/sideB strings ("{team} Win", "Draw or Away Win", "Home or
 * Away Win", "{home} or Draw (1X)", …) and the oracle builder's variants.
 * Returns null when the selection is unrecognised (caller keeps it pending).
 */
function resolveScoreSelection(
  rawSelection: string,
  result: RegistryResult,
): boolean | null {
  const s = normalise(rawSelection);
  const h = result.homeScore;
  const a = result.awayScore;
  const home = normalise(result.homeName);
  const away = normalise(result.awayName);

  // Exact literals first — team names must not shadow them.
  if (s === "draw" || s === "x") return h === a;
  if (s === "1x") return h >= a;
  if (s === "x2") return a >= h;
  if (s === "12" || s === "home or away" || s === "home or away win") return h !== a;
  if (s === "home win or draw" || s === "home or draw") return h >= a;
  if (s === "draw or away win" || s === "away or draw") return a >= h;
  if (s === "home win" || s === "1") return h > a;
  if (s === "away win" || s === "2") return a > h;

  const hasHome = home.length > 0 && s.includes(home);
  const hasAway = away.length > 0 && s.includes(away);

  // Strip the team names, then classify what is left — a team literally
  // named "Draw FC" or "Home United" must not corrupt the word checks.
  let rest = s;
  if (hasHome) rest = rest.split(home).join(" ");
  if (hasAway) rest = rest.split(away).join(" ");
  rest = rest.replace(/\s+/g, " ").trim();

  const wordHome = /\bhome\b/.test(rest);
  const wordAway = /\baway\b/.test(rest);
  const wordDraw = /\bdraw\b/.test(rest);

  if (wordHome && wordAway) return h !== a;
  if (/\b12\b/.test(rest)) return h !== a;
  if (/\b1x\b/.test(rest)) return h >= a;
  if (/\bx2\b/.test(rest)) return a >= h;
  if (wordDraw) {
    if (wordHome && !wordAway) return h >= a;
    if (wordAway && !wordHome) return a >= h;
    // "{team} or Draw (1X)" — the surviving team name carries the side.
    if (hasHome && !hasAway) return h >= a;
    if (hasAway && !hasHome) return a >= h;
    return null;
  }
  if (wordHome) return h > a;
  if (wordAway) return a > h;
  // "{team} Win" / "{team} DNB" — the team name alone carries the side.
  if (hasHome && !hasAway) return h > a;
  if (hasAway && !hasHome) return a > h;

  return null;
}

// ─── Stat O/U factory ─────────────────────────────────────────────────────────

type SideReader = (side: "home" | "away", stats: RegistryStats) => number | null;

/**
 * Generic stat-backed O/U evaluation — the exact side-resolution semantics of
 * the former evaluateStatLeg: totals via "total", team lines via the team
 * name, everything else falls back to the combined total.
 */
function statOuEvaluate(read: SideReader) {
  return (stats: RegistryStats | null, result: RegistryResult, ctx: RegistryEvalContext): RegistryEvaluation => {
    if (!stats) return PENDING; // no stats object yet → retry later
    const line = lineFrom(ctx.marketName, ctx.selection);
    const over = isOverSelection(normalise(ctx.selection));
    const under = isUnderSelection(normalise(ctx.selection));
    if (line === null || (!over && !under)) return PENDING;

    const h = read("home", stats);
    const a = read("away", stats);
    if (h === null || a === null) return noData(ctx.graceElapsed);

    const m = normalise(ctx.marketName);
    const home = normalise(result.homeName);
    const away = normalise(result.awayName);
    let actual: number;
    if (m.includes("total")) actual = h + a;
    else if (m.includes(home) && !m.includes(away)) actual = h;
    else if (m.includes(away) && !m.includes(home)) actual = a;
    else actual = h + a;

    return compareLine(actual, line, over);
  };
}

const readCorners: SideReader = (side, st) => st[side].corners;
const readCards: SideReader = (side, st) => sumOrNull(st[side].yellowCards, st[side].redCards);
const readSot: SideReader = (side, st) => st[side].shotsOnTarget;
const readShots: SideReader = (side, st) => st[side].shots;
const readOffsides: SideReader = (side, st) => st[side].offsides;
const readGoalKicks: SideReader = (side, st) => st[side].goalKicks;
const readSaves: SideReader = (side, st) => st[side].saves;
const readThrowIns: SideReader = (side, st) => st[side].throwIns;
const readInterceptions: SideReader = (side, st) => st[side].interceptions;
const readAerials: SideReader = (side, st) => st[side].aerials;
const readDribbles: SideReader = (side, st) => st[side].dribbles;
const readFouls: SideReader = (side, st) => st[side].fouls;

// ─── Matcher helpers ──────────────────────────────────────────────────────────

const m = (market: string): string => normalise(market);

function startsWithTeamPrefix(team: string, suffix: string): (market: string) => boolean {
  const prefix = normalise(team) + " " + suffix;
  return (market) => m(market).startsWith(prefix);
}

function hasOverUnder(market: string, selection: string): boolean {
  return m(market).includes("o/u") || isOverSelection(normalise(selection)) || isUnderSelection(normalise(selection));
}

// ─── Entries ──────────────────────────────────────────────────────────────────

const defs: MarketDefinition[] = [];

function def(d: MarketDefinition): MarketDefinition {
  defs.push(d);
  return d;
}

// ── Goals: score lines ────────────────────────────────────────────────────────

def({
  id: "GOAL_1H",
  family: "Goals",
  requiredStats: ["halfGoals"],
  matcher: (mk) => m(mk).startsWith("1st half goals o/u"),
  evaluate: (stats, result, ctx) => {
    // Prefer the canonical half split; fall back to the event-timeline
    // halftime score that settlement enriches onto the result (Phase 2).
    const homeHalf = stats?.home.halfGoals ?? result.halftime?.home ?? null;
    const awayHalf = stats?.away.halfGoals ?? result.halftime?.away ?? null;
    if (!stats && result.halftime == null) return PENDING;
    const half = sumOrNull(homeHalf, awayHalf);
    if (half === null) return noData(ctx.graceElapsed);
    return ouDecision(half, ctx.marketName, ctx.selection);
  },
});

def({
  id: "GOAL_2H",
  family: "Goals",
  requiredStats: ["halfGoals"],
  matcher: (mk) => m(mk).startsWith("2nd half goals o/u"),
  evaluate: (stats, result, ctx) => {
    const homeHalf = stats?.home.halfGoals ?? result.halftime?.home ?? null;
    const awayHalf = stats?.away.halfGoals ?? result.halftime?.away ?? null;
    if (!stats && result.halftime == null) return PENDING;
    if (homeHalf === null || awayHalf === null) return noData(ctx.graceElapsed);
    // Second half = full-time total minus what was scored before the break.
    const second = (result.homeScore - homeHalf) + (result.awayScore - awayHalf);
    return ouDecision(second, ctx.marketName, ctx.selection);
  },
});

function teamGoalsDef(side: "home" | "away", id: string, teamField: "homeName" | "awayName", legacyRe: RegExp): MarketDefinition {
  return def({
    id,
    family: "Goals",
    requiredStats: [],
    matcher: (mk, _sel, result) =>
      startsWithTeamPrefix(result[teamField], "goals o/u")(mk) || legacyRe.test(m(mk)),
    evaluate: (_stats, result, ctx) =>
      ouDecision(side === "home" ? result.homeScore : result.awayScore, ctx.marketName, ctx.selection),
  });
}
teamGoalsDef("home", "GOAL_T1", "homeName", /^home (?:team )?goals o\/u /);
teamGoalsDef("away", "GOAL_T2", "awayName", /^away (?:team )?goals o\/u /);

def({
  id: "GOAL_TOT",
  family: "Goals",
  requiredStats: [],
  matcher: (mk) => m(mk).includes("total goals o/u"),
  evaluate: (_stats, result, ctx) =>
    ouDecision(result.homeScore + result.awayScore, ctx.marketName, ctx.selection),
});

// ── Goals: exact counts (score-derived) ──────────────────────────────────────

function exactGoalsDef(side: "home" | "away", id: string, teamField: "homeName" | "awayName"): MarketDefinition {
  return def({
    id,
    family: "Goals",
    requiredStats: [],
    matcher: (mk, _sel, result) => {
      const team = normalise(result[teamField]);
      const name = m(mk);
      return (team.length > 0 && (name.startsWith(`${team} exact `) || name.startsWith(`${team} 4+ goals`)))
        || /^home exact \d+ goals$/.test(name) || /^home 4\+ goals$/.test(name)
        || /^away exact \d+ goals$/.test(name) || /^away 4\+ goals$/.test(name);
    },
    evaluate: (_stats, result, ctx) => {
      const name = m(ctx.marketName);
      const s = normalise(ctx.selection);
      const score = side === "home" ? result.homeScore : result.awayScore;
      if (name.includes("4+ goals")) {
        if (s.includes("4 or more")) return { outcome: score >= 4 ? "won" : "lost", push: false };
        if (s.includes("3 or fewer")) return { outcome: score <= 3 ? "won" : "lost", push: false };
        return PENDING;
      }
      const kMatch = name.match(/exact (\d+) goals/);
      if (!kMatch) return PENDING;
      const k = Number(kMatch[1]);
      if (s.startsWith("exactly")) return { outcome: score === k ? "won" : "lost", push: false };
      if (s.includes("other goal count")) return { outcome: score !== k ? "won" : "lost", push: false };
      // Default: the market's primary side is "Exactly k Goals".
      return { outcome: score === k ? "won" : "lost", push: false };
    },
  });
}
exactGoalsDef("home", "GOAL_EX1", "homeName");
exactGoalsDef("away", "GOAL_EX2", "awayName");

// ── Both Teams To Score ───────────────────────────────────────────────────────

def({
  id: "BTTS",
  family: "Goals",
  requiredStats: [],
  matcher: (mk) => m(mk) === "both teams to score" || m(mk).startsWith("both teams to score"),
  evaluate: (_stats, result, ctx) => {
    const happened = result.homeScore > 0 && result.awayScore > 0;
    const s = normalise(ctx.selection);
    if (/^(yes|btts yes)$/.test(s)) return { outcome: happened ? "won" : "lost", push: false };
    if (/^(no|btts no)$/.test(s)) return { outcome: happened ? "lost" : "won", push: false };
    return PENDING;
  },
});

// ── Match Result + Double Chance (1X2 family, dispatched on selection) ───────

def({
  id: "RES",
  family: "Goals", // the generator stamps result1x2 markets with the Goals family
  requiredStats: [],
  matcher: (mk) => {
    const name = m(mk);
    return name.startsWith("match result")
      || name.startsWith("double chance")
      || name.includes("match winner")
      || name.includes("moneyline")
      || name.includes("winner")
      || /\b1x2\b/.test(name);
  },
  evaluate: (_stats, result, ctx) => {
    const verdict = resolveScoreSelection(ctx.selection, result);
    return verdict === null ? PENDING : { outcome: verdict ? "won" : "lost", push: false };
  },
});

// ── Draw No Bet (oracle + legacy legs) ───────────────────────────────────────

def({
  id: "DNB",
  family: "Match Result",
  requiredStats: [],
  matcher: (mk) => m(mk).includes("draw no bet") || /(^|[^a-z])dnb([^a-z]|$)/.test(m(mk)),
  evaluate: (_stats, result, ctx) => {
    if (result.homeScore === result.awayScore) return { outcome: "void", push: true };
    const verdict = resolveScoreSelection(ctx.selection, result);
    return verdict === null ? PENDING : { outcome: verdict ? "won" : "lost", push: false };
  },
});

// ── Correct Score (score-derived) ─────────────────────────────────────────────

def({
  id: "CS",
  family: "Goals",
  requiredStats: [],
  matcher: (mk) => /^correct score \d+-\d+$/.test(m(mk)),
  evaluate: (_stats, result, ctx) => {
    const name = m(ctx.marketName);
    const scoreMatch = name.match(/^correct score (\d+)-(\d+)$/);
    if (!scoreMatch) return PENDING;
    const wantedH = Number(scoreMatch[1]);
    const wantedA = Number(scoreMatch[2]);
    const exact = result.homeScore === wantedH && result.awayScore === wantedA;
    const s = normalise(ctx.selection);
    if (s === `score ${wantedH}-${wantedA}`) return { outcome: exact ? "won" : "lost", push: false };
    if (s === "other score") return { outcome: exact ? "lost" : "won", push: false };
    // Default: the primary side is the exact score itself.
    return { outcome: exact ? "won" : "lost", push: false };
  },
});

// ── Corners: race + most (totals-based, no timeline needed when decisive) ────

def({
  id: "CORN_RACE",
  family: "Corners",
  requiredStats: ["corners"],
  matcher: (mk) => /^race to \d+ corners/.test(m(mk)),
  evaluate: (stats, result, ctx) => {
    if (!stats) return PENDING;
    const h = stats.home.corners;
    const a = stats.away.corners;
    if (h === null || a === null) return noData(ctx.graceElapsed);
    const nMatch = m(ctx.marketName).match(/^race to (\d+) corners/);
    if (!nMatch) return PENDING;
    const n = Number(nMatch[1]);
    const homeReached = h >= n;
    const awayReached = a >= n;
    if (!homeReached && !awayReached) {
      // The race was never completed — no winner exists (determinable now).
      return { outcome: "void", push: false };
    }
    if (homeReached && awayReached) {
      // Both reached the target: only the timeline says who got there first.
      return noData(ctx.graceElapsed);
    }
    const winner: "home" | "away" = homeReached ? "home" : "away";
    const s = normalise(ctx.selection);
    const home = normalise(result.homeName);
    const away = normalise(result.awayName);
    const pickedHome = s.includes(home) || (/\bhome\b/.test(s) && !s.includes(away));
    const pickedAway = s.includes(away) || (/\baway\b/.test(s) && !s.includes(home));
    if (pickedHome === pickedAway) return PENDING;
    return { outcome: (winner === "home") === pickedHome ? "won" : "lost", push: false };
  },
});

def({
  id: "CORN_MOST",
  family: "Corners",
  requiredStats: ["corners"],
  matcher: (mk) => m(mk).startsWith("most corners"),
  evaluate: (stats, result, ctx) => {
    if (!stats) return PENDING;
    const h = stats.home.corners;
    const a = stats.away.corners;
    if (h === null || a === null) return noData(ctx.graceElapsed);
    const s = normalise(ctx.selection);
    if (m(ctx.marketName).includes("draw")) {
      if (s.includes("equal")) return { outcome: h === a ? "won" : "lost", push: false };
      if (s.includes("unequal")) return { outcome: h !== a ? "won" : "lost", push: false };
      return PENDING;
    }
    if (h === a) return { outcome: "void", push: true }; // dead heat — stake back
    const home = normalise(result.homeName);
    const away = normalise(result.awayName);
    const pickedHome = s.includes(home) || (/\bhome\b/.test(s) && !s.includes(away));
    const pickedAway = s.includes(away) || (/\baway\b/.test(s) && !s.includes(home));
    if (pickedHome === pickedAway) return PENDING;
    const winnerHome = h > a;
    return { outcome: winnerHome === pickedHome ? "won" : "lost", push: false };
  },
});

// ── Corners O/U ───────────────────────────────────────────────────────────────

def({
  id: "CORN_T1",
  family: "Corners",
  requiredStats: ["corners"],
  matcher: (mk, _sel, result) => startsWithTeamPrefix(result.homeName, "corners o/u")(mk),
  evaluate: statOuEvaluate(readCorners),
});
def({
  id: "CORN_T2",
  family: "Corners",
  requiredStats: ["corners"],
  matcher: (mk, _sel, result) => startsWithTeamPrefix(result.awayName, "corners o/u")(mk),
  evaluate: statOuEvaluate(readCorners),
});
def({
  id: "CORN_TOT",
  family: "Corners",
  requiredStats: ["corners"],
  matcher: (mk, sel) => m(mk).includes("corner") && m(mk).includes("o/u") && hasOverUnder(mk, sel),
  evaluate: statOuEvaluate(readCorners),
});

// ── Yellow cards O/U (yellow + red — the unified cards definition) ───────────

def({
  id: "CARD_T1",
  family: "Yellow Cards",
  requiredStats: ["yellowCards", "redCards"],
  matcher: (mk, _sel, result) => startsWithTeamPrefix(result.homeName, "cards o/u")(mk),
  evaluate: statOuEvaluate(readCards),
});
def({
  id: "CARD_T2",
  family: "Yellow Cards",
  requiredStats: ["yellowCards", "redCards"],
  matcher: (mk, _sel, result) => startsWithTeamPrefix(result.awayName, "cards o/u")(mk),
  evaluate: statOuEvaluate(readCards),
});
def({
  id: "CARD_TOT",
  family: "Yellow Cards",
  requiredStats: ["yellowCards", "redCards"],
  matcher: (mk, sel) => m(mk).includes("card") && hasOverUnder(mk, sel) && !m(mk).includes("red card shown"),
  evaluate: statOuEvaluate(readCards),
});

// ── Shots on target O/U (before the generic shots matcher) ──────────────────

def({
  id: "SOT_T1",
  family: "Shots on Target",
  requiredStats: ["shotsOnTarget"],
  matcher: (mk, _sel, result) => {
    const home = startsWithTeamPrefix(result.homeName, "sot o/u")(mk);
    const homeLong = startsWithTeamPrefix(result.homeName, "shots on target o/u")(mk);
    return home || homeLong;
  },
  evaluate: statOuEvaluate(readSot),
});
def({
  id: "SOT_T2",
  family: "Shots on Target",
  requiredStats: ["shotsOnTarget"],
  matcher: (mk, _sel, result) => {
    const away = startsWithTeamPrefix(result.awayName, "sot o/u")(mk);
    const awayLong = startsWithTeamPrefix(result.awayName, "shots on target o/u")(mk);
    return away || awayLong;
  },
  evaluate: statOuEvaluate(readSot),
});
def({
  id: "SOT_TOT",
  family: "Shots on Target",
  requiredStats: ["shotsOnTarget"],
  matcher: (mk, sel) =>
    (m(mk).includes("sot") && hasOverUnder(mk, sel)) || (m(mk).includes("shots on target") && hasOverUnder(mk, sel)),
  evaluate: statOuEvaluate(readSot),
});

// ── Shots towards goal O/U ───────────────────────────────────────────────────

def({
  id: "SHOT_T1",
  family: "Shots Towards Goal",
  requiredStats: ["shots"],
  matcher: (mk, _sel, result) => startsWithTeamPrefix(result.homeName, "shots o/u")(mk),
  evaluate: statOuEvaluate(readShots),
});
def({
  id: "SHOT_T2",
  family: "Shots Towards Goal",
  requiredStats: ["shots"],
  matcher: (mk, _sel, result) => startsWithTeamPrefix(result.awayName, "shots o/u")(mk),
  evaluate: statOuEvaluate(readShots),
});
def({
  id: "SHOT_TOT",
  family: "Shots Towards Goal",
  requiredStats: ["shots"],
  matcher: (mk, sel) => m(mk).includes("shots") && !m(mk).includes("shots on target") && hasOverUnder(mk, sel),
  evaluate: statOuEvaluate(readShots),
});

// ── Offsides O/U ─────────────────────────────────────────────────────────────

def({
  id: "OFF_TOT",
  family: "Offsides",
  requiredStats: ["offsides"],
  matcher: (mk, sel) => m(mk).includes("offside") && hasOverUnder(mk, sel),
  evaluate: statOuEvaluate(readOffsides),
});

// ── Goal kicks O/U ───────────────────────────────────────────────────────────

def({
  id: "GK_T1",
  family: "Goal Kicks",
  requiredStats: ["goalKicks"],
  matcher: (mk, _sel, result) => startsWithTeamPrefix(result.homeName, "goal kicks o/u")(mk),
  evaluate: statOuEvaluate(readGoalKicks),
});
def({
  id: "GK_T2",
  family: "Goal Kicks",
  requiredStats: ["goalKicks"],
  matcher: (mk, _sel, result) => startsWithTeamPrefix(result.awayName, "goal kicks o/u")(mk),
  evaluate: statOuEvaluate(readGoalKicks),
});
def({
  id: "GK_TOT",
  family: "Goal Kicks",
  requiredStats: ["goalKicks"],
  matcher: (mk, sel) => m(mk).includes("goal kick") && hasOverUnder(mk, sel),
  evaluate: statOuEvaluate(readGoalKicks),
});

// ── Saves O/U (team GK Saves before the generic Total Saves) ────────────────

def({
  id: "GK_SV1",
  family: "Goalkeeper",
  requiredStats: ["saves"],
  matcher: (mk, _sel, result) => startsWithTeamPrefix(result.homeName, "gk saves o/u")(mk),
  evaluate: statOuEvaluate(readSaves),
});
def({
  id: "GK_SV2",
  family: "Goalkeeper",
  requiredStats: ["saves"],
  matcher: (mk, _sel, result) => startsWithTeamPrefix(result.awayName, "gk saves o/u")(mk),
  evaluate: statOuEvaluate(readSaves),
});
def({
  id: "SAVE_TOT",
  family: "Saves",
  requiredStats: ["saves"],
  matcher: (mk, sel) => m(mk).includes("save") && hasOverUnder(mk, sel),
  evaluate: statOuEvaluate(readSaves),
});

// ── Throw-ins O/U ────────────────────────────────────────────────────────────

def({
  id: "TI_T1",
  family: "Throw-ins",
  requiredStats: ["throwIns"],
  matcher: (mk, _sel, result) => startsWithTeamPrefix(result.homeName, "throw-ins o/u")(mk),
  evaluate: statOuEvaluate(readThrowIns),
});
def({
  id: "TI_T2",
  family: "Throw-ins",
  requiredStats: ["throwIns"],
  matcher: (mk, _sel, result) => startsWithTeamPrefix(result.awayName, "throw-ins o/u")(mk),
  evaluate: statOuEvaluate(readThrowIns),
});
def({
  id: "TI_TOT",
  family: "Throw-ins",
  requiredStats: ["throwIns"],
  matcher: (mk, sel) => m(mk).includes("throw") && hasOverUnder(mk, sel),
  evaluate: statOuEvaluate(readThrowIns),
});

// ── Interceptions O/U ────────────────────────────────────────────────────────

def({
  id: "INT_T1",
  family: "Interceptions",
  requiredStats: ["interceptions"],
  matcher: (mk, _sel, result) => startsWithTeamPrefix(result.homeName, "interceptions o/u")(mk),
  evaluate: statOuEvaluate(readInterceptions),
});
def({
  id: "INT_T2",
  family: "Interceptions",
  requiredStats: ["interceptions"],
  matcher: (mk, _sel, result) => startsWithTeamPrefix(result.awayName, "interceptions o/u")(mk),
  evaluate: statOuEvaluate(readInterceptions),
});
def({
  id: "INT_TOT",
  family: "Interceptions",
  requiredStats: ["interceptions"],
  matcher: (mk, sel) => m(mk).includes("interception") && hasOverUnder(mk, sel),
  evaluate: statOuEvaluate(readInterceptions),
});

// ── Aerial duels O/U ─────────────────────────────────────────────────────────

def({
  id: "AER_TOT",
  family: "Possession / Metrics",
  requiredStats: ["aerials"],
  matcher: (mk, sel) => m(mk).includes("aerial") && hasOverUnder(mk, sel),
  evaluate: statOuEvaluate(readAerials),
});

// ── Successful dribbles O/U ──────────────────────────────────────────────────

def({
  id: "DRB_TOT",
  family: "Possession / Metrics",
  requiredStats: ["dribbles"],
  matcher: (mk, sel) => m(mk).includes("dribble") && hasOverUnder(mk, sel),
  evaluate: statOuEvaluate(readDribbles),
});

// ── Fouls O/U (legacy legs — the generator has no fouls family today) ───────

def({
  id: "FOUL_TOT",
  family: "Fouls",
  requiredStats: ["fouls"],
  matcher: (mk, sel) => m(mk).includes("foul") && hasOverUnder(mk, sel),
  evaluate: statOuEvaluate(readFouls),
});

// ── Discipline: penalty awarded / red card shown ─────────────────────────────

def({
  id: "PEN_YES",
  family: "Penalty / Sending Off",
  requiredStats: ["penalties"],
  matcher: (mk) => m(mk).includes("penalty awarded") || m(mk).includes("penalties awarded"),
  evaluate: (stats, _result, ctx) => {
    if (!stats) return PENDING;
    const awarded = sumOrNull(stats.home.penalties, stats.away.penalties);
    if (awarded === null) return noData(ctx.graceElapsed);
    const s = normalise(ctx.selection);
    if (/^(yes)$/.test(s)) return { outcome: awarded > 0 ? "won" : "lost", push: false };
    if (/^(no)$/.test(s)) return { outcome: awarded > 0 ? "lost" : "won", push: false };
    return PENDING;
  },
});

def({
  id: "PEN_RED",
  family: "Penalty / Sending Off",
  requiredStats: ["redCards"],
  matcher: (mk) => m(mk).includes("red card shown") || m(mk).includes("red card"),
  evaluate: (stats, _result, ctx) => {
    if (!stats) return PENDING;
    const shown = sumOrNull(stats.home.redCards, stats.away.redCards);
    if (shown === null) return noData(ctx.graceElapsed);
    const s = normalise(ctx.selection);
    if (/^(yes)$/.test(s)) return { outcome: shown > 0 ? "won" : "lost", push: false };
    if (/^(no)$/.test(s)) return { outcome: shown > 0 ? "lost" : "won", push: false };
    return PENDING;
  },
});

// ── Goal in Both Halves (goal timestamps) ────────────────────────────────────

def({
  id: "ADV_GBH",
  family: "Advanced Events",
  requiredStats: ["goalEvents"],
  matcher: (mk) => m(mk) === "goal in both halves",
  evaluate: (_stats, result, ctx) => {
    if (!result.goals) return noData(ctx.graceElapsed);
    // First half = minutes 1–45; second half = 46+. Stoppage-time goals at
    // 45+N fold into 46+ and count as second half (documented limitation —
    // the feed exposes no period id on goal events).
    const inFirst = result.goals.some((g) => g.minute <= 45);
    const inSecond = result.goals.some((g) => g.minute >= 46);
    const happened = inFirst && inSecond;
    const s = normalise(ctx.selection);
    if (/^(yes)$/.test(s)) return { outcome: happened ? "won" : "lost", push: false };
    if (/^(no)$/.test(s)) return { outcome: happened ? "lost" : "won", push: false };
    return PENDING;
  },
});

// ── Goal sequence / Consecutive Goals (real goal timestamps) ────────────────

def({
  id: "GSEQ_2",
  family: "Goal Sequence",
  requiredStats: ["goalEvents"],
  matcher: (mk) => /^2\+ consecutive goals/.test(m(mk)),
  evaluate: (_stats, result, ctx) => consecutiveEvaluation(result, ctx),
});
def({
  id: "GSEQ_3",
  family: "Goal Sequence",
  requiredStats: ["goalEvents"],
  matcher: (mk) => /^3\+ consecutive goals/.test(m(mk)),
  evaluate: (_stats, result, ctx) => consecutiveEvaluation(result, ctx),
});
// Legacy run lengths (4+, …) keep the name-parsed kernel.
def({
  id: "GSEQ_LEGACY",
  family: "Goal Sequence",
  requiredStats: ["goalEvents"],
  matcher: (mk) => /^\d+\+ consecutive goals/.test(m(mk)),
  evaluate: (_stats, result, ctx) => consecutiveEvaluation(result, ctx),
});

def({
  id: "GOAL_CONSEC_A_NO",
  family: "Consecutive Goals",
  requiredStats: ["goalEvents"],
  matcher: (mk, _sel, result) =>
    m(mk).includes("consecutive goals") && m(mk).includes("(3 in a row)")
    && startsWithTeamPrefix(result.homeName, "consecutive goals (3 in a row)")(mk),
  evaluate: (_stats, result, ctx) => consecutiveEvaluation(result, ctx),
});
def({
  id: "GOAL_CONSEC_B_NO",
  family: "Consecutive Goals",
  requiredStats: ["goalEvents"],
  matcher: (mk, _sel, result) =>
    m(mk).includes("consecutive goals") && m(mk).includes("(3 in a row)")
    && startsWithTeamPrefix(result.awayName, "consecutive goals (3 in a row)")(mk),
  evaluate: (_stats, result, ctx) => consecutiveEvaluation(result, ctx),
});
def({
  id: "GOAL_CONSEC_EITHER_NO",
  family: "Consecutive Goals",
  requiredStats: ["goalEvents"],
  matcher: (mk) =>
    m(mk).startsWith("either team consecutive goals") || m(mk) === "consecutive goals (3 in a row)",
  evaluate: (_stats, result, ctx) => consecutiveEvaluation(result, ctx),
});

// ── Goalkeeper clean sheets (score-derived) ──────────────────────────────────

def({
  id: "GK_CS1",
  family: "Goalkeeper",
  requiredStats: [],
  matcher: (mk, _sel, result) =>
    startsWithTeamPrefix(result.homeName, "gk clean sheet")(mk) || m(mk).startsWith("home gk clean sheet"),
  evaluate: (_stats, result, ctx) => {
    const clean = result.awayScore === 0;
    const yes = normalise(ctx.selection) === "yes";
    return { outcome: clean === yes ? "won" : "lost", push: false };
  },
});
def({
  id: "GK_CS2",
  family: "Goalkeeper",
  requiredStats: [],
  matcher: (mk, _sel, result) =>
    startsWithTeamPrefix(result.awayName, "gk clean sheet")(mk) || m(mk).startsWith("away gk clean sheet"),
  evaluate: (_stats, result, ctx) => {
    const clean = result.homeScore === 0;
    const yes = normalise(ctx.selection) === "yes";
    return { outcome: clean === yes ? "won" : "lost", push: false };
  },
});

// ── Legacy clean sheets ("{team} Clean Sheet" — oracle builder + old legs) ──

def({
  id: "CLEAN_SHEET",
  family: "Goals",
  requiredStats: [],
  matcher: (mk, _sel, result) => {
    const name = m(mk);
    if (!name.includes("clean sheet")) return false;
    const home = normalise(result.homeName);
    const away = normalise(result.awayName);
    return (home.length > 0 && name.includes(home)) || (away.length > 0 && name.includes(away))
      || name.startsWith("home clean sheet") || name.startsWith("away clean sheet");
  },
  evaluate: (_stats, result, ctx) => {
    const name = m(ctx.marketName);
    const home = normalise(result.homeName);
    const away = normalise(result.awayName);
    const homeMarket = name.includes("home") || (home.length > 0 && name.includes(home));
    const clean = homeMarket ? result.awayScore === 0 : result.homeScore === 0;
    const yes = normalise(ctx.selection) === "yes";
    return { outcome: clean === yes ? "won" : "lost", push: false };
  },
});

// ── Odd/Even totals (legacy legs) ────────────────────────────────────────────

def({
  id: "ODD_EVEN",
  family: "Goals",
  requiredStats: [],
  matcher: (mk, sel) => {
    const name = m(mk);
    const s = normalise(sel);
    return /odd\s*\/\s*even|total.*odd|total.*even/.test(name) && (s.includes("odd") || s.includes("even"));
  },
  evaluate: (_stats, result, ctx) => {
    const total = result.homeScore + result.awayScore;
    const odd = total % 2 === 1;
    const s = normalise(ctx.selection);
    if (s.includes("odd")) return { outcome: odd ? "won" : "lost", push: false };
    if (s.includes("even")) return { outcome: odd ? "lost" : "won", push: false };
    return PENDING;
  },
});

// ─── Last-resort scoreline selection (book-style legs) ───────────────────────
//
// The legacy cascade resolved a scoreline from the SELECTION alone
// ("Draw", "Home Win", "{team} Win", …) whenever no earlier rule claimed the
// leg. Registered last so every specific matcher gets first refusal — same
// relative ordering the cascade had after its stat/BTTS/DC/DNB branches.

def({
  id: "LEGACY_SCORE_SELECTION",
  family: "Match Result",
  requiredStats: [],
  matcher: (_mk, sel) => {
    const s = normalise(sel);
    return s === "draw" || /\bwin(?:ner)?\b/.test(s);
  },
  evaluate: (_stats, result, ctx) => {
    const verdict = resolveScoreSelection(ctx.selection, result);
    return verdict === null ? PENDING : { outcome: verdict ? "won" : "lost", push: false };
  },
});

// ─── Registry resolution ──────────────────────────────────────────────────────

const byId = new Map<string, MarketDefinition>(defs.map((d) => [d.id, d]));

/**
 * Strip the global counter the generator appends: "GOAL_TOT_17" → "GOAL_TOT".
 * Stable ids without a numeric tail (GOAL_CONSEC_A_NO) pass through intact.
 */
export function registryIdFromMarketId(marketId: string): string {
  return marketId.replace(/_\d+$/, "");
}

/** True when the generator's market id maps to a registry entry. */
export function isRegisteredMarketId(marketId: string): boolean {
  return byId.has(registryIdFromMarketId(marketId));
}

/** The entry for a registry id, or null. */
export function getMarketDefinition(registryId: string): MarketDefinition | null {
  return byId.get(registryId) ?? null;
}

/**
 * Resolve a market reference to its registry entry: an explicit marketId
 * wins (the settlement dispatch contract); name+selection falls back to the
 * matchers for stored legs captured before ids were persisted.
 */
export function resolveMarketDefinition(
  ref: { marketId?: string | null; marketName?: string | null; selection?: string | null },
  result: RegistryResult,
): MarketDefinition | null {
  if (ref.marketId) {
    const byRegistryId = byId.get(registryIdFromMarketId(ref.marketId));
    if (byRegistryId) return byRegistryId;
  }
  const name = ref.marketName?.trim();
  if (!name) return null;
  const selection = ref.selection?.trim() ?? "";
  for (const d of defs) {
    if (d.matcher(name, selection, result)) return d;
  }
  return null;
}

/** Every registry entry — enumerated by the CI parity test. */
export const MARKET_REGISTRY: readonly MarketDefinition[] = Object.freeze([...defs]);

// ─── Adapters into the normalized stats shape ────────────────────────────────

/** Settlement path: canonical multi-source stats → registry stats. */
export function registryStatsFromCanonical(stats: CanonicalMatchStats | null | undefined): RegistryStats | null {
  if (!stats) return null;
  const side = (t: TeamStats): SideStats => ({
    corners: t.corners,
    yellowCards: t.yellowCards,
    redCards: t.redCards,
    shots: t.shots,
    shotsOnTarget: t.shotsOnTarget,
    fouls: t.fouls,
    offsides: t.offsides,
    saves: t.saves,
    throwIns: t.throwIns,
    goalKicks: t.goalKicks,
    possession: t.possession,
    penalties: t.penalties,
    interceptions: t.interceptions,
    dribbles: t.dribbling,
    aerials: t.aerialBattlesWon,
    // The canonical aggregator has no first-half split — 1H/2H lines stay
    // pending (then grace-void) rather than being guessed from the total.
    halfGoals: null,
  });
  return { home: side(stats.home), away: side(stats.away) };
}

/**
 * Live post-match path: the ESPN boxscore key space → registry stats.
 * Missing keys are null (never zero): an unreported stat stays pending
 * instead of being treated as an observed 0.
 */
export function registryStatsFromBoxscore(bs: Record<string, number> | null): RegistryStats | null {
  if (!bs) return null;
  const g = (key: string): number | null => {
    const v = bs[key];
    return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
  };
  const side = (p: "home" | "away"): SideStats => ({
    corners: g(`${p}Corners`),
    yellowCards: g(`${p}Cards`),
    redCards: g(`${p}RedCards`),
    shots: g(`${p}Shots`),
    shotsOnTarget: g(`${p}Sot`),
    fouls: g(`${p}Fouls`),
    offsides: g(`${p}Offsides`),
    saves: g(`${p}Saves`),
    throwIns: g(`${p}ThrowIns`),
    goalKicks: g(`${p}GoalKicks`),
    possession: g(`${p}Possession`),
    // The boxscore exposes penalty GOALS, not awards — awards stay null so
    // Penalty Awarded waits for the canonical stats pass.
    penalties: null,
    interceptions: g(`${p}Interceptions`),
    dribbles: g(`${p}Dribbles`),
    aerials: g(`${p}Aerials`),
    halfGoals: null,
  });
  return { home: side("home"), away: side("away") };
}
