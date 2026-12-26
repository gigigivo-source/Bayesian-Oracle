import { describe, expect, it } from "vitest";
import {
  buildRealLambdas,
  combineCornerMultipliers,
  MAX_COMBINED_CORNER_MULT,
  MAX_TOTAL_CORNERS,
  resolveRealXg,
  type RealProfiles,
} from "./realLambdas";
import { deriveFromGoals, getAnchors } from "./statisticalAnchors";
import { analyseFormationMismatch } from "./players";
import { clamp } from "./stats";
import { emptyCanonicalMatchStats } from "../data/types";
import type { FixtureLite, MatchSummary, TeamForm } from "../espn";

// Minimal FixtureLite — same shape the VA scanner passes to runEngineFromReal(fx, null).
function bundesligaFixture(overUnder: number): FixtureLite {
  const team = (side: "home" | "away", name: string) => ({
    id: `${side}-id`,
    name,
    shortName: name,
    abbrev: side === "home" ? "FCB" : "FCU",
    logo: null,
    color: null,
    score: null,
    homeAway: side,
  });

  return {
    id: "401",
    leagueSlug: "ger.1",
    leagueName: "Bundesliga",
    date: "2026-09-15T19:00:00Z",
    state: "pre",
    statusDetail: "Scheduled",
    venue: null,
    home: team("home", "Bayern Munich"),
    away: team("away", "1. FC Union Berlin"),
    neutralSite: false,
    odds: { overUnder },
  };
}

const total = (fx: FixtureLite) => {
  const { lam } = buildRealLambdas(fx, null, undefined);
  return lam.homeGoals + lam.awayGoals;
};

describe("buildRealLambdas — market O/U sanity guard", () => {
  it("A. rejects a 4.5 O/U line for a Bundesliga fixture (league anchor ~3.02) and keeps total goals near the anchor", () => {
    const anchor = getAnchors("ger.1").avgGoals;

    // ESPN reported overUnder 4.5 for Bayern Munich vs 1. FC Union Berlin — 1.63
    // goals above the league anchor. Blending it dragged total goals to ~4.0 and
    // manufactured a fake BTTS edge, so the line must be rejected.
    expect(Math.abs(4.5 + 0.15 - anchor)).toBeGreaterThan(1.0);

    const t = total(bundesligaFixture(4.5));

    expect(t).toBeGreaterThanOrEqual(2.5);
    expect(t).toBeLessThanOrEqual(3.5);
  });

  it("B. still applies a plausible 3.5 O/U line for a Bundesliga fixture", () => {
    const anchor = getAnchors("ger.1").avgGoals;

    expect(Math.abs(3.5 + 0.15 - anchor)).toBeLessThanOrEqual(1.0);

    const t = total(bundesligaFixture(3.5));

    expect(t).toBeGreaterThan(3.0);
  });
});

// ─── Combined corner-multiplier cap (1.15) + total corners λ cap (11.0) ─────

function engFixture(): FixtureLite {
  const team = (side: "home" | "away", name: string, abbrev: string) => ({
    id: `${side}-id`,
    name,
    shortName: name,
    abbrev,
    logo: null,
    color: null,
    score: null,
    homeAway: side,
  });
  return {
    id: "eng-1",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-09-20T15:00:00Z",
    state: "pre",
    statusDetail: "Scheduled",
    venue: null,
    home: team("home", "Arsenal", "ARS"),
    away: team("away", "Everton", "EVE"),
    neutralSite: false,
    odds: null,
  };
}

function teamForm(
  teamId: string,
  teamName: string,
  gfAvg: number,
  gaAvg: number,
  n = 3,
): TeamForm {
  return {
    teamId,
    teamName,
    games: Array.from({ length: n }, () => ({
      date: "2026-09-01",
      opponent: "Opp",
      opponentLogo: null,
      result: "D",
      scoreFor: 1,
      scoreAgainst: 1,
      atVs: "vs",
      competition: "League",
    })),
    gfAvg,
    gaAvg,
    points: n,
  };
}

function summaryWith(
  homeForm: TeamForm | null,
  awayForm: TeamForm | null,
  homeFormation: string | null,
  awayFormation: string | null,
  extra?: Record<string, unknown>,
): MatchSummary {
  return {
    odds: null,
    homeForm,
    awayForm,
    h2h: [],
    homeLineup: [],
    awayLineup: [],
    lineupAvailable: false,
    homeFormation,
    awayFormation,
    venue: null,
    boxscore: null,
    ...extra,
  } as unknown as MatchSummary;
}

/** Form-derived homeShare — same formula buildRealLambdas uses (no market/H2H). */
function formHomeShare(
  hf: TeamForm,
  af: TeamForm,
  avgGoals: number,
  homeAdv = 1.08,
): number {
  const homeExp = ((hf.gfAvg * af.gaAvg) / avgGoals) * homeAdv;
  const awayExp = (af.gfAvg * hf.gaAvg) / avgGoals;
  const formTotal = clamp(homeExp + awayExp, 0.5, 7.0);
  return clamp(homeExp / formTotal, 0.2, 0.8);
}

describe("buildRealLambdas — combined corner-multiplier cap at 1.15", () => {
  it("1. tactical 1.12 × formation 1.15 × wing 1.05 (=1.353) is clamped to 1.15", () => {
    expect(MAX_COMBINED_CORNER_MULT).toBe(1.15);
    expect(1.12 * 1.15 * 1.05).toBeCloseTo(1.3524, 4);
    expect(combineCornerMultipliers(1.12, 1.15, 1.05)).toBe(1.15);

    // Fixture that produces the triple-stack: attacking-vs-defensive form
    // (tactical 1.12) + 4-3-3-vs-5-3-2 mismatch (formation 1.15, wing 1.05).
    const fmm = analyseFormationMismatch("4-3-3", "5-3-2");
    expect(fmm.cornerMultiplier).toBeCloseTo(1.15 * 1.05, 10);

    const fx = engFixture();
    const sum = summaryWith(
      teamForm("h", "Arsenal", 2.4, 0.8, 3),
      teamForm("a", "Everton", 1.0, 0.8, 3),
      "4-3-3",
      "5-3-2",
    );
    const { lam, notes } = buildRealLambdas(fx, sum, undefined);

    // The mult-cap note fires with the decomposed product.
    expect(notes.some((n) => n.startsWith("CORNERS MULT CAP"))).toBe(true);

    // Effective multiplier = lam total / pre-multiplier derive total.
    const anchors = getAnchors("eng.1");
    const homeShare = formHomeShare(sum.homeForm!, sum.awayForm!, anchors.avgGoals);
    const lamGoals = lam.homeGoals + lam.awayGoals;
    const pre = deriveFromGoals(lamGoals, homeShare, anchors);
    const preTotal = pre.homeCorners + pre.awayCorners;
    const lamTotal = lam.homeCorners + lam.awayCorners;

    // Total-cap must not interfere with the measurement.
    expect(lamTotal).toBeLessThan(MAX_TOTAL_CORNERS);
    expect(notes.some((n) => n.startsWith("CORNERS CAP:"))).toBe(false);

    const effective = lamTotal / preTotal;
    expect(effective).toBeCloseTo(1.15, 6);
    expect(effective).not.toBeCloseTo(1.12 * 1.15 * 1.05, 2);
  });

  it("2. product 1.05 (below the cap) passes through unchanged", () => {
    expect(combineCornerMultipliers(1.05, 1.0, 1.0)).toBeCloseTo(1.05, 10);
    expect(combineCornerMultipliers(1.0, 1.0, 1.05)).toBeCloseTo(1.05, 10);

    // Both-open form (tactical 1.05) + neutral 4-4-2-vs-4-4-2 (1.0 × 1.0).
    const fmm = analyseFormationMismatch("4-4-2", "4-4-2");
    expect(fmm.cornerMultiplier).toBe(1.0);

    const fx = engFixture();
    const sum = summaryWith(
      teamForm("h", "Arsenal", 1.5, 1.5, 3),
      teamForm("a", "Everton", 1.5, 1.5, 3),
      "4-4-2",
      "4-4-2",
    );
    const { lam, notes } = buildRealLambdas(fx, sum, undefined);

    expect(notes.some((n) => n.startsWith("CORNERS MULT CAP"))).toBe(false);

    const anchors = getAnchors("eng.1");
    const homeShare = formHomeShare(sum.homeForm!, sum.awayForm!, anchors.avgGoals);
    const lamGoals = lam.homeGoals + lam.awayGoals;
    const pre = deriveFromGoals(lamGoals, homeShare, anchors);
    const effective =
      (lam.homeCorners + lam.awayCorners) / (pre.homeCorners + pre.awayCorners);
    expect(effective).toBeCloseTo(1.05, 6);
  });
});

describe("buildRealLambdas — total corners λ cap at 11.0", () => {
  it("3. high-xG fixture that would exceed 11.0 before the cap returns exactly 11.0", () => {
    expect(MAX_TOTAL_CORNERS).toBe(11.0);

    const fx = engFixture();
    const sum = summaryWith(null, null, null, null, {
      __homeXg: 3.5,
      __awayXg: 3.0,
      __homeXgSource: "bzzoiro-match",
    });
    const { lam, notes } = buildRealLambdas(fx, sum, undefined);

    // Pre-cap total is above the ceiling (anchor 10.2 + 0.6/goals + no mult).
    const anchors = getAnchors("eng.1");
    const lamGoals = lam.homeGoals + lam.awayGoals;
    const pre = deriveFromGoals(lamGoals, anchors.homePossession, anchors);
    expect(pre.homeCorners + pre.awayCorners).toBeGreaterThan(11.0);

    expect(lam.homeCorners + lam.awayCorners).toBeCloseTo(11.0, 10);
    expect(notes.some((n) => n.startsWith("CORNERS CAP:"))).toBe(true);
  });

  it("4. low-xG fixture below 11.0 is left unchanged (cap does not fire)", () => {
    const fx = engFixture();
    const sum = summaryWith(null, null, null, null, {
      __homeXg: 0.8,
      __awayXg: 0.7,
      __homeXgSource: "bzzoiro-match",
    });
    const { lam, notes } = buildRealLambdas(fx, sum, undefined);

    const lamTotal = lam.homeCorners + lam.awayCorners;
    expect(lamTotal).toBeLessThan(11.0);
    expect(notes.some((n) => n.startsWith("CORNERS CAP:"))).toBe(false);

    // Unchanged = lam total equals the pre-cap derive total (combined mult 1.0).
    const anchors = getAnchors("eng.1");
    const lamGoals = lam.homeGoals + lam.awayGoals;
    const pre = deriveFromGoals(lamGoals, anchors.homePossession, anchors);
    expect(lamTotal).toBeCloseTo(pre.homeCorners + pre.awayCorners, 10);
  });
});

describe("buildRealLambdas — real-input provenance and betting evidence", () => {
  function statProfile(teamId: string, provider = "ESPN Boxscore", samples = 5): NonNullable<RealProfiles["home"]> {
    const distribution = (mean: number) => ({ mean, std: 1.2, n: samples });
    return {
      teamId,
      samples,
      shots: distribution(13),
      sot: distribution(5),
      corners: distribution(5),
      cards: distribution(2),
      fouls: distribution(11),
      offsides: distribution(2),
      saves: distribution(3),
      possession: distribution(52),
      passes: distribution(480),
      passAccuracy: distribution(82),
      crosses: distribution(18),
      longBalls: distribution(55),
      tackles: distribution(16),
      clearances: distribution(20),
      interceptions: distribution(10),
      blockedShots: distribution(4),
      providers: [provider],
      fieldSources: {
        shots: [provider],
        sot: [provider],
        corners: [provider],
        cards: [provider],
        fouls: [provider],
        offsides: [provider],
        saves: [provider],
        possession: [provider],
        passes: [provider],
        passAccuracy: [provider],
        crosses: [provider],
        longBalls: [provider],
        tackles: [provider],
        clearances: [provider],
        interceptions: [provider],
        blockedShots: [provider],
      },
    };
  }

  function attributedAdvancedStats(values = { xg: 1.4, xga: 1.1, shots: 13 }) {
    const stats = emptyCanonicalMatchStats({
      leagueSlug: "eng.1",
      eventId: "eng-1",
      homeTeam: "Arsenal",
      awayTeam: "Everton",
      date: "2026-09-20T15:00:00Z",
      state: "pre",
    });
    stats.home.xg = values.xg;
    stats.home.xga = values.xga;
    stats.home.shots = values.shots;
    stats.away.xg = values.xg;
    stats.away.xga = values.xga;
    stats.away.shots = values.shots;
    stats.metadata.source = "StatsBomb";
    stats.metadata.sources = ["StatsBomb"];
    stats.metadata.fieldSources = {
      home: { xg: "StatsBomb", xga: "StatsBomb", shots: "StatsBomb" },
      away: { xg: "StatsBomb", xga: "StatsBomb", shots: "StatsBomb" },
    };
    return stats;
  }

  it("marks an anchor-only model as no-data and exposes no provider sources", () => {
    const { deepStats } = buildRealLambdas(engFixture(), null);
    expect(deepStats.sources).toEqual([]);
    expect(deepStats.provenance?.hasUsableEvidence).toBe(false);
    expect(deepStats.provenance?.status).toBe("no-data");
    expect(deepStats.provenance?.dataQuality).toBe("Synthetic");
    expect(deepStats.provenance?.fields.home.xg?.basis).toBe("model_estimate");
    expect(deepStats.provenance?.fields.home.xg?.sourceNames).toEqual([]);
  });

  it("does not treat a source label with a null xG value as an observed xG input", () => {
    const summary = summaryWith(null, null, null, null, {
      __homeXg: null,
      __awayXg: null,
      __homeXgSource: "bzzoiro-team-avg",
      __awayXgSource: "bzzoiro-team-avg",
    });
    const resolved = resolveRealXg(summary);

    expect(resolved.homeXgSource).toBe("anchor");
    expect(resolved.awayXgSource).toBe("anchor");
    expect(resolved.xgSource).toBe("anchor");
  });

  it("keeps attributed xG usable for rank-only output when no other source fields exist", () => {
    const summary = summaryWith(null, null, null, null, {
      __homeXg: 0.8,
      __awayXg: 1.1,
      __homeXgSource: "bzzoiro-match",
      __awayXgSource: "bzzoiro-match",
    });
    const { deepStats } = buildRealLambdas(engFixture(), summary);

    expect(deepStats.provenance?.hasUsableEvidence).toBe(true);
    expect(deepStats.provenance?.status).toBe("rank-only");
    expect(deepStats.provenance?.advancedEvidence.qualified).toBe(false);
    expect(deepStats.sources.map((source) => source.name)).toContain("Bzzoiro");
  });

  it("records shot-proxy xG as derived and never counts it as provider xG", () => {
    const profile = statProfile("home-id");
    const away = statProfile("away-id");
    const { deepStats } = buildRealLambdas(engFixture(), null, { home: profile, away });
    const evidence = deepStats.provenance!.advancedEvidence;

    expect(deepStats.provenance?.fields.home.xg?.basis).toBe("shot_proxy");
    expect(evidence.home.xg).toBe(false);
    expect(evidence.away.xg).toBe(false);
    expect(evidence.home.shots).toBe(true);
    expect(evidence.away.shots).toBe(true);
    expect(evidence.qualified).toBe(false);
    expect(deepStats.provenance?.status).toBe("rank-only");
    expect(deepStats.sources.map((source) => source.name)).toContain("ESPN Boxscore");
  });

  it("does not treat a profile-wide provider label as field-attributed usable evidence", () => {
    const profile = statProfile("home-id");
    delete profile.fieldSources;

    const { deepStats } = buildRealLambdas(engFixture(), null, { home: profile, away: null });

    expect(deepStats.provenance?.hasUsableEvidence).toBe(false);
    expect(deepStats.provenance?.advancedEvidence.qualified).toBe(false);
    expect(deepStats.provenance?.status).toBe("no-data");
  });

  it("qualifies only when xG, xGA and total shots are field-attributed for each side", () => {
    const canonicalStats = attributedAdvancedStats();
    const { deepStats } = buildRealLambdas(engFixture(), null, undefined, canonicalStats);
    const evidence = deepStats.provenance!.advancedEvidence;

    expect(evidence.home).toEqual({ xg: true, xga: true, shots: true });
    expect(evidence.away).toEqual({ xg: true, xga: true, shots: true });
    expect(evidence.observedTotal).toBe(6);
    expect(evidence.qualified).toBe(true);
    expect(deepStats.provenance?.status).toBe("qualified");
    expect(deepStats.provenance?.dataQuality).toBe("Real");
    expect(deepStats.provenance?.fields.home.xg?.basis).toBe("model_estimate");
    expect(deepStats.provenance?.fields.home.xg?.sourceNames).toEqual(["StatsBomb"]);
    expect(deepStats.metadata?.fieldSources).toEqual(canonicalStats.metadata.fieldSources);
  });

  it("qualifies provider xG/xGA averages for both average and season_average measurement bases", () => {
    for (const basis of ["average", "season_average"] as const) {
      const stats = attributedAdvancedStats();
      stats.metadata.fieldMeasurementBasis = {
        home: { xg: basis, xga: basis, shots: basis },
        away: { xg: basis, xga: basis, shots: basis },
      };

      const { deepStats } = buildRealLambdas(engFixture(), null, undefined, stats);

      expect(deepStats.provenance?.advancedEvidence.qualified).toBe(true);
      expect(deepStats.provenance?.advancedEvidence.observedTotal).toBe(6);
    }
  });

  it("preserves rolling-average basis and sample counts without treating them as target-match observations", () => {
    const stats = attributedAdvancedStats();
    stats.metadata.fieldMeasurementBasis = {
      home: { xg: "rolling_average", xga: "rolling_average", shots: "rolling_average" },
      away: { xg: "rolling_average", xga: "rolling_average", shots: "rolling_average" },
    };
    stats.metadata.fieldSampleSizes = {
      home: { xg: 10, xga: 10, shots: 10 },
      away: { xg: 10, xga: 10, shots: 10 },
    };

    const { deepStats } = buildRealLambdas(engFixture(), null, undefined, stats);

    expect(deepStats.provenance?.advancedEvidence.qualified).toBe(true);
    expect(deepStats.provenance?.fields.home.xg?.sampleSize).toBe(10);
    expect(deepStats.provenance?.fields.home.xg?.note).toContain("rolling average");
    expect(deepStats.provenance?.fields.home.xga?.basis).toBe("historical_average");
    expect(deepStats.provenance?.fields.home.xga?.sampleSize).toBe(10);
    expect(deepStats.provenance?.fields.home.shots?.basis).toBe("historical_average");
    expect(deepStats.provenance?.fields.home.shots?.sampleSize).toBe(10);
  });

  it("uses attributed canonical shots when cached profile samples lack field lineage", () => {
    const home = statProfile("home-id");
    const away = statProfile("away-id");
    delete home.fieldSources;
    delete away.fieldSources;
    home.shots = { mean: 22, std: 1, n: 5 };
    away.shots = { mean: 19, std: 1, n: 5 };

    const { deepStats } = buildRealLambdas(
      engFixture(), null, { home, away }, attributedAdvancedStats(),
    );

    expect(deepStats.homeShotsAvg).toBe(13);
    expect(deepStats.awayShotsAvg).toBe(13);
    expect(deepStats.provenance?.fields.home.shots?.basis).toBe("provider_stat");
    expect(deepStats.provenance?.fields.home.shots?.sourceNames).toEqual(["StatsBomb"]);
    expect(deepStats.provenance?.advancedEvidence.qualified).toBe(true);
  });

  it("accepts explicitly reported zero stats but rejects unattributed non-null values", () => {
    const zeroStats = attributedAdvancedStats({ xg: 0, xga: 0, shots: 0 });
    const sourcedZero = buildRealLambdas(engFixture(), null, undefined, zeroStats).deepStats;
    expect(sourcedZero.provenance?.advancedEvidence.qualified).toBe(true);
    expect(sourcedZero.provenance?.fields.home.xga?.sourceNames).toEqual(["StatsBomb"]);

    const unattributedStats = attributedAdvancedStats();
    delete unattributedStats.metadata.fieldSources;
    const unattributed = buildRealLambdas(engFixture(), null, undefined, unattributedStats).deepStats;
    expect(unattributed.provenance?.hasUsableEvidence).toBe(true);
    expect(unattributed.provenance?.advancedEvidence.qualified).toBe(false);
    expect(unattributed.provenance?.advancedEvidence.home.xg).toBe(false);
    expect(unattributed.provenance?.fields.home.xga?.sourceNames).toEqual([]);
  });

  it("does not count non-finite provider values as advanced evidence", () => {
    const invalidStats = attributedAdvancedStats();
    invalidStats.home.xg = Number.NaN;
    invalidStats.home.xga = null;
    invalidStats.home.shots = null;
    invalidStats.away.xg = Number.POSITIVE_INFINITY;
    invalidStats.away.xga = null;
    invalidStats.away.shots = null;

    const { deepStats } = buildRealLambdas(engFixture(), null, undefined, invalidStats);

    expect(deepStats.provenance?.advancedEvidence.home).toEqual({ xg: false, xga: false, shots: false });
    expect(deepStats.provenance?.advancedEvidence.away).toEqual({ xg: false, xga: false, shots: false });
    expect(deepStats.provenance?.advancedEvidence.qualified).toBe(false);
  });
});
