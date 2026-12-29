import { describe, expect, it } from "vitest";
import type { FixtureLite } from "@/lib/espn";
import {
  canonicalIdentityForStatsQuery,
  type OracleStatsFetchResult,
} from "@/lib/data/oracleStatsService";
import type {
  CanonicalMetricKey,
  CanonicalMetricObservation,
  MeasurementBasis,
} from "@/lib/data/oracleContract";
import type { V6LiveMarket } from "./v6-predictor-server";
import { v8LiveInputFromResolved } from "./v8-predictor-server";
import { extractLiveConstitutionFeatures } from "@/lib/backtest/liveConstitutionFeatures";
import type { HistoricalFixture, HistoricalOddsQuote, HistoricalOddsPhase } from "@/lib/backtest/ingestion";

const KICKOFF = "2027-01-02T15:00:00.000Z";
const PREDICTION_AT = new Date("2027-01-02T14:45:00.000Z");
const POST_CUTOFF_AT = new Date("2027-01-02T14:45:01.000Z");
const fixture = {
  id: "fixture-provider-inputs",
  leagueSlug: "eng.1",
  leagueName: "Premier League",
  date: KICKOFF,
  state: "pre",
  statusDetail: "Scheduled",
  venue: null,
  neutralSite: false,
  home: { name: "Arsenal FC" },
  away: { name: "Chelsea FC" },
} as FixtureLite;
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

const identity = canonicalIdentityForStatsQuery({
  leagueSlug: fixture.leagueSlug,
  eventId: fixture.id,
  homeTeam: fixture.home.name,
  awayTeam: fixture.away.name,
  date: fixture.date,
  state: "pre",
});

function observation(
  metric: CanonicalMetricKey,
  side: "home" | "away",
  source: string,
  basis: MeasurementBasis,
  value: number,
): CanonicalMetricObservation {
  return {
    metric,
    value,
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
      timestamp: "2027-01-02T14:00:00.000Z",
      as_of_date: "2027-01-01",
      measurement_basis: basis,
      sample_size: 5,
      ...(source === "Oracle Academy" ? { fetch_method: "local_dataset" } : {}),
    },
  } as CanonicalMetricObservation;
}

function providerStats(): OracleStatsFetchResult {
  const specs: Array<{
    metric: CanonicalMetricKey;
    home: [string, MeasurementBasis, number];
    away: [string, MeasurementBasis, number];
  }> = [
    { metric: "team_xG", home: ["Bzzoiro", "rolling_average", 1.4], away: ["PitchAPI", "season_average", 1.2] },
    { metric: "team_xGA", home: ["Bzzoiro", "rolling_average", 1.1], away: ["PitchAPI", "season_average", 0.9] },
    { metric: "goals_scored", home: ["ESPN", "rolling_average", 1.5], away: ["ESPN", "rolling_average", 1.3] },
    { metric: "goals_conceded", home: ["ESPN", "rolling_average", 1.2], away: ["ESPN", "rolling_average", 1] },
    { metric: "corner_average_per_game", home: ["PitchAPI", "season_average", 5.2], away: ["PitchAPI", "season_average", 4.8] },
  ];
  const lifecycle: Record<string, unknown> = {};
  for (const spec of specs) {
    lifecycle[spec.metric] = {
      status: "observed",
      metric: spec.metric,
      observations: [
        observation(spec.metric, "home", ...spec.home),
        observation(spec.metric, "away", ...spec.away),
      ],
      failures: [],
      pending_source_names: [],
    };
  }
  return { lifecycle } as OracleStatsFetchResult;
}

describe("V8 live provider input mapping", () => {
  it("combines real Bzzoiro, ESPN, and PitchAPI averages without relabelling them", () => {
    const input = v8LiveInputFromResolved(fixture, market, providerStats(), PREDICTION_AT);
    expect(input).not.toBeNull();
    expect(input?.homeXg).toBe(1.4);
    expect(input?.awayXg).toBe(1.2);
    expect(input?.features.slice(0, 10)).toEqual([1.4, 1.1, 1.5, 1.2, 5.2, 1.2, 0.9, 1.3, 1, 4.8]);
  });

  it("accepts explicitly tagged ESPN season_average goals without rewriting the basis", () => {
    const stats = structuredClone(providerStats());
    for (const metric of ["goals_scored", "goals_conceded"] as const) {
      const state = stats.lifecycle[metric];
      if (!state || state.status !== "observed") throw new Error(`missing ${metric} fixture state`);
      for (const observation of state.observations) {
        observation.measurement_basis = "season_average";
        observation.provenance.measurement_basis = "season_average";
      }
    }

    const input = v8LiveInputFromResolved(fixture, market, stats, PREDICTION_AT);
    expect(input).not.toBeNull();
    expect(input?.features.slice(2, 4)).toEqual([1.5, 1.2]);
  });

  it("does not turn a current-match observation into a pre-match average", () => {
    const stats = structuredClone(providerStats());
    const state = stats.lifecycle.team_xG;
    if (state?.status === "observed") {
      const first = state.observations[0]!;
      stats.lifecycle.team_xG = {
        ...state,
        observations: [{
          ...first,
          measurement_basis: "match_observation",
          provenance: {
            ...first.provenance,
            measurement_basis: "match_observation",
          },
        } as CanonicalMetricObservation, ...state.observations.slice(1)],
      } as typeof state;
    }
    expect(v8LiveInputFromResolved(fixture, market, stats, PREDICTION_AT)).toBeNull();
  });

  it("keeps a real book's timestamped decision line but rejects a closing quote", () => {
    expect(v8LiveInputFromResolved(fixture, market, providerStats(), PREDICTION_AT)).not.toBeNull();
    expect(v8LiveInputFromResolved(fixture, { ...market, observedAt: PREDICTION_AT.toISOString() }, providerStats(), PREDICTION_AT)).not.toBeNull();
    expect(v8LiveInputFromResolved(fixture, { ...market, observedAt: POST_CUTOFF_AT.toISOString() }, providerStats(), PREDICTION_AT)).toBeNull();
    expect(v8LiveInputFromResolved(fixture, { ...market, timestampBasis: "provider-published" as V6LiveMarket["timestampBasis"] }, providerStats(), PREDICTION_AT)).toBeNull();
  });

  it("rejects unverified provider and metric mappings instead of relabelling them", () => {
    for (const source of ["datafc", "ESPN"]) {
      const stats = structuredClone(providerStats());
      const state = stats.lifecycle.team_xG;
      if (state?.status === "observed") {
        const [home, away] = state.observations;
        stats.lifecycle.team_xG = {
          ...state,
          observations: [
            {
              ...home!,
              measurement_basis: source === "ESPN" ? "rolling_average" : "season_average",
              provenance: {
                ...home!.provenance,
                source_name: source,
                measurement_basis: source === "ESPN" ? "rolling_average" : "season_average",
              },
            } as CanonicalMetricObservation,
            away!,
          ],
        } as typeof state;
      }
      expect(v8LiveInputFromResolved(fixture, market, stats, PREDICTION_AT)).toBeNull();
    }
  });

  it("keeps aggregate and feed labels out of the causal market input", () => {
    expect(v8LiveInputFromResolved(fixture, { ...market, bookmaker: "Bzzoiro Consensus" }, providerStats(), PREDICTION_AT)).toBeNull();
    expect(v8LiveInputFromResolved(fixture, { ...market, bookmaker: "ESPN Pickcenter" }, providerStats(), PREDICTION_AT)).toBeNull();
  });

  it("rejects a non-canonical bookmaker label instead of retaining a different selected book", () => {
    expect(v8LiveInputFromResolved(
      fixture,
      { ...market, bookmaker: " Bet365 " },
      providerStats(),
      PREDICTION_AT,
    )).toBeNull();
  });

  it("does not substitute closing-only ESPN or consensus rows for opening bookmaker quotes", () => {
    const historical: HistoricalFixture = {
      id: fixture.id,
      league_slug: fixture.leagueSlug,
      league_name: fixture.leagueName,
      home_team: fixture.home.name,
      away_team: fixture.away.name,
      kickoff_at: KICKOFF,
      prediction_at: PREDICTION_AT.toISOString(),
      neutral_site: false,
      pre_match_observations: [],
    };
    const quote = (
      bookmaker: string,
      timestamp: string,
      phase: HistoricalOddsPhase = "decision",
      selection = "Home",
    ): HistoricalOddsQuote => ({
      fixture_id: fixture.id,
      phase,
      observed_at: timestamp,
      timestamp_basis: "client-observed-response",
      bookmaker,
      market_label: "h2h",
      selection,
      line: null,
      decimal_odds: selection === "Home" ? market.home : selection === "Draw" ? market.draw : market.away,
      source: "The Odds API",
    });
    const observations = ["team_xG", "team_xGA", "goals_scored", "goals_conceded", "corner_average_per_game"]
      .flatMap((metric) => {
        const key = metric as CanonicalMetricKey;
        const isXg = key === "team_xG" || key === "team_xGA";
        const isCorner = key === "corner_average_per_game";
        return [
          observation(key, "home", isXg ? "Bzzoiro" : isCorner ? "PitchAPI" : "ESPN", isXg ? "rolling_average" : isCorner ? "season_average" : "rolling_average", 1),
          observation(key, "away", isXg || isCorner ? "PitchAPI" : "ESPN", isXg || isCorner ? "season_average" : "rolling_average", 1),
        ];
      });
    const rows = (bookmaker: string, timestamp: string, phase: HistoricalOddsPhase) =>
      (["Home", "Draw", "Away"] as const).map((selection) => quote(bookmaker, timestamp, phase, selection));
    const closing = [
      ...rows("ESPN Pickcenter", "2027-01-02T14:50:00.000Z", "closing"),
      ...rows("Bzzoiro Consensus", "2027-01-02T14:50:00.000Z", "closing"),
    ];
    expect(extractLiveConstitutionFeatures(historical, closing, observations)).toBeNull();
    const opening = rows("Bet365", "2027-01-02T14:30:00.000Z", "decision");
    expect(extractLiveConstitutionFeatures(historical, opening, observations)).not.toBeNull();
    expect(extractLiveConstitutionFeatures(historical, [...closing, ...opening], observations)).not.toBeNull();
  });
});
