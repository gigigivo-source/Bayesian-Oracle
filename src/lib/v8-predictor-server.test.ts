import { describe, expect, it } from "vitest";
import type { FixtureLite } from "@/lib/espn";
import { canonicalIdentityForStatsQuery } from "@/lib/data/oracleStatsService";
import type { CanonicalMetricObservation } from "@/lib/data/oracleContract";
import type { OracleStatsFetchResult } from "@/lib/data/oracleStatsService";
import type { V6LiveMarket } from "./v6-predictor-server";
import { v8LiveInputFromResolved } from "./v8-predictor-server";
import { validV8LiveInput } from "./v8-predictor-provenance";

const KICKOFF = "2027-01-02T15:00:00.000Z";
const PREDICTION_AT = new Date("2027-01-02T14:45:00.000Z");

function fixture(state: "pre" | "post" = "pre"): FixtureLite {
  return {
    id: "fixture-1",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: KICKOFF,
    state,
    statusDetail: state === "pre" ? "Scheduled" : "FT",
    venue: null,
    neutralSite: false,
    home: { name: "Arsenal FC" } as FixtureLite["home"],
    away: { name: "Chelsea FC" } as FixtureLite["away"],
  };
}

const marketOverround = 1 / 2.2 + 1 / 3.4 + 1 / 3.1;
const market: V6LiveMarket = {
  home: 2.2,
  draw: 3.4,
  away: 3.1,
  bookmaker: "Bet365",
  observedAt: "2027-01-02T14:30:00.000Z",
  timestampBasis: "client-observed-response",
  probabilities: [
    1 / 2.2 / marketOverround,
    1 / 3.4 / marketOverround,
    1 / 3.1 / marketOverround,
  ],
  overround: marketOverround,
};

function statsResult(): OracleStatsFetchResult {
  const identity = canonicalIdentityForStatsQuery({
    leagueSlug: "eng.1",
    eventId: "fixture-1",
    homeTeam: "Arsenal FC",
    awayTeam: "Chelsea FC",
    date: KICKOFF,
    state: "pre",
  });
  const specs = [
    ["team_xG", "Understat", "rolling_average", 1.4],
    ["team_xGA", "Understat", "rolling_average", 1.1],
    ["goals_scored", "Oracle Academy", "historical_average", 1.5],
    ["goals_conceded", "Oracle Academy", "historical_average", 1.2],
    ["corner_average_per_game", "Oracle Academy", "historical_average", 5.2],
  ] as const;
  const lifecycle: Record<string, unknown> = {};
  for (const [metric, source, basis, baseValue] of specs) {
    const observations = (["home", "away"] as const).map((side): CanonicalMetricObservation => {
      const rolling = source === "Understat";
      return {
        metric,
        value: baseValue + (side === "away" ? -0.2 : 0),
        unit: metric === "corner_average_per_game" ? "corners_per_game" : "goals",
        measurement_basis: basis,
        subject: {
          entity_type: "team",
          canonical_team_id: side === "home" ? identity.canonical_home_team_id : identity.canonical_away_team_id,
          canonical_competition_id: identity.canonical_competition_id,
          canonical_event_id: identity.canonical_event_id,
          home_away_orientation: side,
        },
        provenance: {
          source_name: source,
          timestamp: rolling ? "2027-01-02T14:00:00.000Z" : PREDICTION_AT.toISOString(),
          as_of_date: "2027-01-01",
          measurement_basis: basis,
          sample_size: 3,
          fetch_method: rolling ? "python_scraper" : "local_dataset",
        },
      } as CanonicalMetricObservation;
    });
    lifecycle[metric] = { status: "observed", metric, observations, failures: [], pending_source_names: [] };
  }
  return { lifecycle } as OracleStatsFetchResult;
}

describe("V8 live causal input bridge", () => {
  it("accepts the complete pre-kickoff feature set without relabelling market time", () => {
    const input = v8LiveInputFromResolved(fixture(), market, statsResult(), PREDICTION_AT);
    expect(input).not.toBeNull();
    expect(input?.features).toHaveLength(13);
    expect(validV8LiveInput(input)).toBe(true);
    expect(input?.homeXg).toBe(1.4);
    expect(input?.awayXg).toBe(1.2);
    expect(input?.market.timestampBasis).toBe("client-observed-response");
  });

  it("binds features to the retained probabilities within the market tolerance", () => {
    const input = v8LiveInputFromResolved(fixture(), market, statsResult(), PREDICTION_AT);
    if (!input) throw new Error("expected a complete live input");
    const probabilities = input.market.probabilities.map((probability) =>
      Number(probability.toFixed(6))
    ) as [number, number, number];
    const rounded = {
      ...input,
      market: { ...input.market, probabilities },
      features: [
        ...input.features.slice(0, 10),
        ...probabilities.map((probability) => Math.log(probability)),
      ],
    };
    expect(validV8LiveInput(rounded)).toBe(true);
  });

  it("reports the rejected observation basis in intake diagnostics", () => {
    const stats = statsResult();
    const xg = stats.lifecycle.team_xG;
    if (xg?.status === "observed") {
      const home = xg.observations[0] as CanonicalMetricObservation;
      home.measurement_basis = "season_average";
      home.provenance.measurement_basis = "season_average";
    }
    const issues: string[] = [];

    expect(v8LiveInputFromResolved(
      fixture(),
      market,
      stats,
      PREDICTION_AT,
      (issue) => issues.push(issue),
    )).toBeNull();
    expect(issues).toContain("live_feature_extraction_failed");
    expect(issues.some((issue) =>
      issue.startsWith("no_valid_home_team_xG") && issue.includes("Understat:season_average")
    )).toBe(true);
  });

  it("retains only causal observations and rejects a snapshot cutoff crossing", () => {
    const cutoff = new Date("2027-01-02T14:50:00.000Z");
    const input = v8LiveInputFromResolved(
      fixture(),
      market,
      statsResult(),
      PREDICTION_AT,
      undefined,
      cutoff,
    );
    expect(input).not.toBeNull();
    expect(input?.causalObservedAt).toContain(market.observedAt);
    expect(input?.causalObservedAt.every((timestamp) => Date.parse(timestamp) < cutoff.getTime())).toBe(true);

    const issues: string[] = [];
    expect(v8LiveInputFromResolved(
      fixture(),
      market,
      statsResult(),
      PREDICTION_AT,
      (issue) => issues.push(issue),
      new Date("2027-01-02T14:45:00.000Z"),
    )).toBeNull();
    expect(issues).toContain("invalid_or_post_snapshot_cutoff");

    const lateMarketIssues: string[] = [];
    expect(v8LiveInputFromResolved(
      fixture(),
      { ...market, observedAt: "2027-01-02T14:50:00.000Z" },
      statsResult(),
      PREDICTION_AT,
      (issue) => lateMarketIssues.push(issue),
      cutoff,
    )).toBeNull();
    expect(lateMarketIssues).toContain("market_after_snapshot_cutoff");
    expect(v8LiveInputFromResolved(
      fixture(), market, statsResult(), PREDICTION_AT, undefined, new Date("invalid"),
    )).toBeNull();
  });

  it("fails closed for late, missing, wrong-state, or post-kickoff inputs", () => {
    const late = statsResult();
    const xg = late.lifecycle.team_xG;
    if (xg?.status === "observed") {
      xg.observations[0]!.provenance.timestamp = "2027-01-02T14:46:00.000Z";
    }
    expect(v8LiveInputFromResolved(fixture(), market, late, PREDICTION_AT)).toBeNull();

    const missing = statsResult();
    delete missing.lifecycle.goals_scored;
    expect(v8LiveInputFromResolved(fixture(), market, missing, PREDICTION_AT)).toBeNull();
    expect(v8LiveInputFromResolved(fixture("post"), market, statsResult(), PREDICTION_AT)).toBeNull();
    expect(v8LiveInputFromResolved(fixture(), null, statsResult(), PREDICTION_AT)).toBeNull();
    expect(v8LiveInputFromResolved(fixture(), { ...market, bookmaker: "Consensus" }, statsResult(), PREDICTION_AT)).toBeNull();
    expect(v8LiveInputFromResolved(fixture(), { ...market, observedAt: null as never }, statsResult(), PREDICTION_AT)).toBeNull();
    expect(v8LiveInputFromResolved(fixture(), { ...market, observedAt: "2027-01-02T14:46:00.000Z" }, statsResult(), PREDICTION_AT)).toBeNull();
    expect(v8LiveInputFromResolved(fixture(), market, statsResult(), new Date(KICKOFF))).toBeNull();
    const malformed = { lifecycle: { team_xG: { status: "observed", observations: null } } } as unknown as OracleStatsFetchResult;
    expect(v8LiveInputFromResolved(fixture(), market, malformed, PREDICTION_AT)).toBeNull();
  });
});
