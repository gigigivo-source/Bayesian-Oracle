import { describe, expect, it } from "vitest";
import {
  buildRealLambdas,
  MIN_FORM_GAMES,
  MIN_PROFILE_SAMPLES,
  resolveRealXg,
} from "./realLambdas";
import type { FixtureLite, MatchSummary, TeamForm } from "../espn";
import type { CanonicalMatchStats, TeamStats } from "../data/types";
import type { StatDistribution, TeamStatProfile } from "./sofascore";

function fixture(neutralSite = false): FixtureLite {
  const team = (side: "home" | "away", name: string) => ({
    id: `${side}-id`,
    name,
    shortName: name,
    abbrev: side === "home" ? "HOM" : "AWY",
    logo: null,
    color: null,
    score: null,
    homeAway: side,
  });
  return {
    id: "real-lambda-fixture",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: "2026-09-20T15:00:00Z",
    state: "pre",
    statusDetail: "Scheduled",
    venue: null,
    home: team("home", "Home FC"),
    away: team("away", "Away FC"),
    neutralSite,
  };
}

function form(teamId: string, teamName: string, gfAvg: number, gaAvg: number, games = 3): TeamForm {
  return {
    teamId,
    teamName,
    gfAvg,
    gaAvg,
    points: games,
    games: Array.from({ length: games }, (_, index) => ({
      date: `2026-09-${String(index + 1).padStart(2, "0")}`,
      opponent: "Opponent",
      opponentLogo: null,
      result: "D",
      scoreFor: gfAvg,
      scoreAgainst: gaAvg,
      atVs: "vs",
      competition: "League",
    })),
  };
}

function summary(homeForm: TeamForm | null, awayForm: TeamForm | null, extra: Record<string, unknown> = {}): MatchSummary {
  return {
    odds: null,
    homeForm,
    awayForm,
    h2h: [],
    homeLineup: [],
    awayLineup: [],
    lineupAvailable: false,
    homeFormation: null,
    awayFormation: null,
    venue: null,
    boxscore: null,
    ...extra,
  } as unknown as MatchSummary;
}

const NULL_TEAM_STATS: TeamStats = {
  goals: null,
  xg: null,
  xga: null,
  xgPerShot: null,
  shots: null,
  shotsOnTarget: null,
  shotsOffTarget: null,
  blockedShots: null,
  corners: null,
  goalKicks: null,
  throwIns: null,
  freeKicks: null,
  penalties: null,
  yellowCards: null,
  redCards: null,
  fouls: null,
  offsides: null,
  possession: null,
  passes: null,
  passAccuracy: null,
  saves: null,
  goalsConceded: null,
  cleanSheet: null,
  dribbling: null,
  aerialBattlesWon: null,
  interceptions: null,
  tackles: null,
  clearances: null,
  avgCornersPerGame: null,
  avgCardsPerGame: null,
};

function canonicalStats(
  home: Partial<TeamStats> = {},
  away: Partial<TeamStats> = {},
): CanonicalMatchStats {
  return {
    home: { ...NULL_TEAM_STATS, ...home },
    away: { ...NULL_TEAM_STATS, ...away },
    metadata: {
      source: "test-observation",
      fetchedAt: "2026-09-20T12:00:00Z",
      matchDate: "2026-09-20",
      leagueSlug: "eng.1",
    },
  };
}

function profile(samples: number, overrides: Partial<TeamStatProfile> = {}): TeamStatProfile {
  const dist = (mean: number): StatDistribution => ({ mean, std: 1, n: samples });
  return {
    teamId: "profile-team",
    samples,
    shots: dist(13),
    sot: dist(4.5),
    corners: dist(5),
    cards: dist(2),
    fouls: dist(11),
    offsides: dist(2),
    saves: dist(3),
    possession: dist(50),
    passes: dist(420),
    passAccuracy: dist(82),
    crosses: dist(16),
    longBalls: dist(24),
    tackles: dist(16),
    clearances: dist(18),
    interceptions: dist(9),
    blockedShots: dist(4),
    ...overrides,
  };
}

function profileDist(mean: number, samples: number): StatDistribution {
  return { mean, std: 1, n: samples };
}

describe("resolveRealXg — reported evidence only", () => {
  it("returns null when no feed reports xG; shot profiles do not become xG proxies", () => {
    const result = resolveRealXg(null, null, {
      home: profile(20),
      away: profile(20),
    });
    expect(result.realHomeXG).toBeNull();
    expect(result.realAwayXG).toBeNull();
    expect(result.xgSource).toBe("unavailable");
  });

  it("preserves reported xG and its source", () => {
    const result = resolveRealXg(
      { __homeXg: 1.8, __awayXg: 0.9, __homeXgSource: "bzzoiro-match" } as never,
      null,
    );
    expect(result.realHomeXG).toBe(1.8);
    expect(result.realAwayXG).toBe(0.9);
    expect(result.homeXgSource).toBe("bzzoiro-match");
    expect(result.awayXgSource).toBe("bzzoiro-match");
    expect(result.xgSource).toBe("bzzoiro-match");
  });

  it("keeps provenance side-specific when xG sources are mixed", () => {
    const result = resolveRealXg(
      { __homeXg: 1.8, __homeXgSource: "bzzoiro-match" } as never,
      canonicalStats({}, { xg: 0.8 }),
    );
    expect(result.homeXgSource).toBe("bzzoiro-match");
    expect(result.awayXgSource).toBe("aggregator");
    expect(result.xgSource).toBe("mixed");
  });
});

describe("buildRealLambdas — missing evidence remains null", () => {
  it("does not synthesize goal or secondary lambdas from league anchors", () => {
    const result = buildRealLambdas(fixture(), null);
    const { lam, lambdaStatuses } = result;

    expect(result.formInsufficient).toBe(true);
    expect(lam.homeGoals).toBeNull();
    expect(lam.awayGoals).toBeNull();
    expect(lam.homeCorners).toBeNull();
    expect(lam.awayCorners).toBeNull();
    expect(lam.homeCards).toBeNull();
    expect(lam.homeSot).toBeNull();
    expect(lam.homeShots).toBeNull();
    expect(lam.homeOffsides).toBeNull();
    expect(lam.homeGoalKicks).toBeNull();
    expect(lam.homeSaves).toBeNull();
    expect(lam.homeThrowIns).toBeNull();
    expect(lam.homeFouls).toBeNull();
    expect(lam.aerialTotal).toBeNull();
    expect(lam.passesTotal).toBeNull();
    expect(lam.interceptionsHome).toBeNull();
    expect(lam.dribblingHome).toBeNull();
    expect(lam.redCardProb).toBeNull();
    expect(lam.penaltyProb).toBeNull();
    expect(lambdaStatuses.homeGoals.status).toBe("insufficient_data");
    expect(lambdaStatuses.homeCorners.status).toBe("insufficient_data");
    expect(lambdaStatuses.redCardProb.status).toBe("insufficient_data");
    expect(result.notes.join(" ")).toMatch(/GOAL LAMBDAS UNAVAILABLE/);
  });

  it("requires at least three valid form games per team and derives goals only from those form fields", () => {
    expect(MIN_FORM_GAMES).toBe(3);
    const short = buildRealLambdas(
      fixture(),
      summary(form("h", "Home FC", 1.8, 0.9, 2), form("a", "Away FC", 1.2, 1.5, 3)),
    );
    expect(short.lam.homeGoals).toBeNull();
    expect(short.lambdaStatuses.homeGoals.status).toBe("insufficient_data");

    const sufficient = buildRealLambdas(
      fixture(),
      summary(form("h", "Home FC", 1.8, 0.9, 3), form("a", "Away FC", 1.2, 1.5, 4)),
    );
    expect(sufficient.lam.homeGoals).toBeCloseTo((1.8 + 1.5) / 2, 10);
    expect(sufficient.lam.awayGoals).toBeCloseTo((1.2 + 0.9) / 2, 10);
    expect(sufficient.lambdaStatuses.homeGoals.status).toBe("form-derived");
    expect(sufficient.lambdaStatuses.awayGoals.status).toBe("form-derived");
    expect(sufficient.lambdaStatuses.homeGoals.samples).toBe(3);
    expect(sufficient.deepStats.homeXg).toBeNull();
    expect(sufficient.deepStats.awayXg).toBeNull();
  });

  it("preserves the provider of each form-derived goal-lambda input", () => {
    const home = { ...form("h", "Home FC", 1.8, 0.9), source: "StatsBomb" };
    const away = { ...form("a", "Away FC", 1.2, 1.5), source: "API-Football" };
    const result = buildRealLambdas(fixture(), summary(home, away));

    expect(result.lambdaStatuses.homeGoals.source).toBe("StatsBomb home GF + API-Football away GA form");
    expect(result.lambdaStatuses.awayGoals.source).toBe("API-Football away GF + StatsBomb home GA form");
    expect(result.deepStats.sources).toContainEqual({
      name: "StatsBomb",
      trust: null,
      coverage: "home form",
    });
    expect(result.deepStats.sources).toContainEqual({
      name: "API-Football",
      trust: null,
      coverage: "away form",
    });
  });

  it("uses canonical xG field provenance instead of the generic aggregator label", () => {
    const stats = canonicalStats({ xg: 2.1 }, { xg: 0.7 });
    const trace = {
      stats,
      cacheKey: "statsbomb-test",
      attempts: [],
      fieldSources: {
        home: { xg: "StatsBomb" },
        away: { xg: "StatsBomb" },
      },
    } as never;
    const result = buildRealLambdas(fixture(), null, undefined, stats, null, trace);

    expect(result.lambdaStatuses.homeGoals.source).toBe("StatsBomb");
    expect(result.lambdaStatuses.homeGoals.reason).toContain("Observed home xG reported by StatsBomb");
    expect(result.lambdaStatuses.awayGoals.source).toBe("StatsBomb");
    expect(result.deepStats.sources).toContainEqual({
      name: "StatsBomb",
      trust: null,
      coverage: "home.xg, away.xg",
    });
  });

  it("keeps expected goals against separate from goals conceded in engine stats and provenance", () => {
    const stats = canonicalStats(
      { goalsConceded: 0.4, xga: 1.6 },
      { goalsConceded: 1.8, xga: 0.7 },
    );
    const trace = {
      stats,
      cacheKey: "xga-provenance-test",
      attempts: [],
      fieldSources: {
        home: { goalsConceded: "API-Football", xga: "Understat" },
        away: { goalsConceded: "API-Football", xga: "Understat" },
      },
    } as never;

    const result = buildRealLambdas(fixture(), null, undefined, stats, null, trace);

    expect(result.deepStats.homeXga).toBe(1.6);
    expect(result.deepStats.awayXga).toBe(0.7);
    expect(result.deepStats.homeGaAvg).toBe(0.4);
    expect(result.deepStats.awayGaAvg).toBe(1.8);
    expect(result.deepStats.provenance).toMatchObject({
      homeXga: { source: "Understat", basis: "reported-stat" },
      awayXga: { source: "Understat", basis: "reported-stat" },
      homeGaAvg: { source: "API-Football", basis: "reported-stat" },
      awayGaAvg: { source: "API-Football", basis: "reported-stat" },
    });
  });

  it("uses a real xG observation directly and labels it observed", () => {
    const result = buildRealLambdas(
      fixture(),
      summary(null, null, {
        __homeXg: 2.1,
        __awayXg: 0.7,
        __homeXgSource: "bzzoiro-match",
      }),
    );
    expect(result.lam.homeGoals).toBe(2.1);
    expect(result.lam.awayGoals).toBe(0.7);
    expect(result.lambdaStatuses.homeGoals.status).toBe("observed");
    expect(result.lambdaStatuses.awayGoals.source).toBe("bzzoiro-match");
  });

  it("preserves Bzzoiro rolling xG lineage and its real sample counts", () => {
    const result = buildRealLambdas(
      fixture(),
      summary(null, null),
      undefined,
      null,
      {
        data: { homeXG: 1.5, awayXG: 0.95 },
        source: "bzzoiro-team-avg",
        homeSamples: 4,
        awaySamples: 4,
        sourceAttempts: [{
          source: "Bzzoiro",
          status: "used",
          detail: "rolling xG projection from 4 finished matches per team",
        }],
      },
    );

    expect(result.lam.homeGoals).toBe(1.5);
    expect(result.lam.awayGoals).toBe(0.95);
    expect(result.lambdaStatuses.homeGoals).toMatchObject({
      status: "form-derived",
      source: "bzzoiro-team-avg",
      samples: 4,
    });
    expect(result.lambdaStatuses.homeGoals.reason).toContain("rolling xG");
    expect(result.notes).toContain("xG source Bzzoiro: used — rolling xG projection from 4 finished matches per team");
  });
});

describe("buildRealLambdas — observed secondary fields only", () => {
  it("publishes total shots from canonical observations or sufficiently sampled profile means with lineage", () => {
    const stats = canonicalStats({ shots: 14 }, { shots: 11 });
    const trace = {
      stats,
      cacheKey: "shots-lineage-test",
      attempts: [],
      fieldSources: {
        home: { shots: "API-Football" },
        away: { shots: "API-Football" },
      },
    } as never;
    const canonical = buildRealLambdas(fixture(), null, undefined, stats, null, trace);
    expect(canonical.deepStats.homeShotsAvg).toBe(14);
    expect(canonical.deepStats.awayShotsAvg).toBe(11);
    expect(canonical.deepStats.provenance).toMatchObject({
      homeShotsAvg: { source: "API-Football", basis: "reported-stat" },
      awayShotsAvg: { source: "API-Football", basis: "reported-stat" },
    });

    const profileFor = (teamId: string, mean: number) => ({
      ...profile(3, { shots: profileDist(mean, 3) }),
      teamId,
      providers: ["ESPN Boxscore"],
      fieldProviders: { shots: ["ESPN Boxscore"] },
    });
    const sampled = buildRealLambdas(fixture(), null, {
      home: profileFor("home", 12.5),
      away: profileFor("away", 10.25),
    });
    expect(sampled.deepStats.homeShotsAvg).toBe(12.5);
    expect(sampled.deepStats.awayShotsAvg).toBe(10.25);
    expect(sampled.deepStats.provenance).toMatchObject({
      homeShotsAvg: { source: "ESPN Boxscore", samples: 3, basis: "profile-mean" },
      awayShotsAvg: { source: "ESPN Boxscore", samples: 3, basis: "profile-mean" },
    });

    const tooSmall = buildRealLambdas(fixture(), null, {
      home: profileFor("home", 12.5),
      away: { ...profileFor("away", 10.25), shots: profileDist(10.25, 2) },
    });
    expect(tooSmall.deepStats.homeShotsAvg).toBe(12.5);
    expect(tooSmall.deepStats.awayShotsAvg).toBeNull();
  });

  it("uses sampled profile values as-is and rejects profile distributions below threshold", () => {
    expect(MIN_PROFILE_SAMPLES).toBe(3);
    const accepted = buildRealLambdas(fixture(), null, {
      home: profile(3, { corners: profileDist(6.25, 3) }),
      away: profile(8, { corners: profileDist(4.4, 8) }),
    });
    expect(accepted.lam.homeCorners).toBe(6.25);
    expect(accepted.lam.awayCorners).toBe(4.4);
    expect(accepted.lambdaStatuses.homeCorners.status).toBe("observed");
    expect(accepted.lambdaStatuses.homeCorners.samples).toBe(3);

    const rejected = buildRealLambdas(fixture(), null, {
      home: profile(2, { corners: profileDist(6.25, 2) }),
      away: profile(2, { corners: profileDist(4.4, 2) }),
    });
    expect(rejected.lam.homeCorners).toBeNull();
    expect(rejected.lam.awayCorners).toBeNull();
    expect(rejected.lambdaStatuses.homeCorners.reason).toMatch(/at least 3/);
  });

  it("does not reinterpret raw corner/card event counts as pre-match rates", () => {
    const rawCounts = buildRealLambdas(
      fixture(),
      null,
      undefined,
      canonicalStats(
        { corners: 8, yellowCards: 3, redCards: 1 },
        { corners: 5, yellowCards: 2, redCards: 0 },
      ),
    );
    expect(rawCounts.lam.homeCorners).toBeNull();
    expect(rawCounts.lam.awayCorners).toBeNull();
    expect(rawCounts.lam.homeCards).toBeNull();
    expect(rawCounts.lam.awayCards).toBeNull();
    expect(rawCounts.lambdaStatuses.homeCorners.status).toBe("insufficient_data");
    expect(rawCounts.lambdaStatuses.homeCards.status).toBe("insufficient_data");
    expect(rawCounts.deepStats.homeCornersAvg).toBeNull();
    expect(rawCounts.deepStats.homeCardsAvg).toBeNull();

    const averages = buildRealLambdas(
      fixture(),
      null,
      undefined,
      canonicalStats(
        { corners: 8, yellowCards: 3, avgCornersPerGame: 5.25, avgCardsPerGame: 1.6 },
        { corners: 5, yellowCards: 2, avgCornersPerGame: 4.1, avgCardsPerGame: 2.2 },
      ),
    );
    expect(averages.lam.homeCorners).toBe(5.25);
    expect(averages.lam.awayCorners).toBe(4.1);
    expect(averages.lam.homeCards).toBe(1.6);
    expect(averages.lam.awayCards).toBe(2.2);
  });

  it("uses observed interception/dribbling fields only, never tackles or pressing proxies", () => {
    const observed = buildRealLambdas(
      fixture(),
      null,
      undefined,
      canonicalStats(
        { interceptions: 12, dribbling: 5, tackles: 90 },
        { interceptions: 8, dribbling: 3, tackles: 70 },
      ),
    );
    expect(observed.lam.interceptionsHome).toBe(12);
    expect(observed.lam.interceptionsAway).toBe(8);
    expect(observed.lam.dribblingHome).toBe(5);
    expect(observed.lam.dribblingAway).toBe(3);

    const proxiesOnly = buildRealLambdas(
      fixture(),
      null,
      undefined,
      canonicalStats({ tackles: 90 }, { tackles: 70 }),
    );
    expect(proxiesOnly.lam.interceptionsHome).toBeNull();
    expect(proxiesOnly.lam.interceptionsAway).toBeNull();
    expect(proxiesOnly.lam.dribblingHome).toBeNull();
    expect(proxiesOnly.lam.dribblingAway).toBeNull();
  });

  it("does not turn raw red-card or penalty counts into probabilities", () => {
    const result = buildRealLambdas(
      fixture(),
      null,
      undefined,
      canonicalStats(
        { redCards: 2, penalties: 1 },
        { redCards: 1, penalties: 2 },
      ),
    );
    expect(result.lam.redCardProb).toBeNull();
    expect(result.lam.penaltyProb).toBeNull();
    expect(result.lambdaStatuses.redCardProb.reason).toMatch(/not a probability/);
    expect(result.lambdaStatuses.penaltyProb.reason).toMatch(/not a probability/);
  });
});

describe("buildRealLambdas — missing metadata is neutral", () => {
  it("does not add a home advantage or missing-referee adjustment", () => {
    const formSummary = summary(
      form("h", "Home FC", 2.0, 0.8, 4),
      form("a", "Away FC", 1.0, 1.4, 4),
    );
    const homeVenue = buildRealLambdas(fixture(false), formSummary, undefined, canonicalStats(
      { avgCardsPerGame: 2.1 },
      { avgCardsPerGame: 1.7 },
    ));
    const neutralVenue = buildRealLambdas(fixture(true), formSummary, undefined, canonicalStats(
      { avgCardsPerGame: 2.1 },
      { avgCardsPerGame: 1.7 },
    ));

    expect(homeVenue.lam.homeGoals).toBe(neutralVenue.lam.homeGoals);
    expect(homeVenue.lam.awayGoals).toBe(neutralVenue.lam.awayGoals);
    expect(homeVenue.lam.homeCards).toBe(neutralVenue.lam.homeCards);
    expect(homeVenue.lam.awayCards).toBe(neutralVenue.lam.awayCards);
    expect(homeVenue.notes.join(" ")).not.toMatch(/home advantage/i);
    expect(homeVenue.deepStats.matchContext?.biasStatement).toMatch(/No home-advantage multiplier/);
  });
});
