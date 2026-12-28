import { describe, expect, it } from "vitest";
import { canonicalIdentityForStatsQuery } from "../data/oracleStatsService";
import type { CanonicalMetricObservation } from "../data/oracleContract";
import type { HistoricalFixture, HistoricalOddsQuote } from "./ingestion";
import {
  constitutionCausalViolations,
  extractConstitutionFeatures,
  type ConstitutionMetric,
  type ConstitutionSide,
} from "./constitutionGuardedFeatures";

const PREDICTION_AT = "2025-01-01T14:30:00.000Z";
const KICKOFF_AT = "2025-01-01T15:00:00.000Z";

function makeFixture(): HistoricalFixture {
  const fixture: HistoricalFixture = {
    id: "fdata:eng.1:2025-01-01:15:00:arsenal:chelsea",
    league_slug: "eng.1",
    league_name: "Premier League",
    kickoff_at: KICKOFF_AT,
    prediction_at: PREDICTION_AT,
    home_team: "Arsenal",
    away_team: "Chelsea",
    neutral_site: false,
    pre_match_observations: [],
  };
  const identity = canonicalIdentityForStatsQuery({
    leagueSlug: fixture.league_slug,
    eventId: fixture.id,
    homeTeam: fixture.home_team,
    awayTeam: fixture.away_team,
    date: fixture.kickoff_at,
    state: "pre",
  });
  const specs: Array<readonly [ConstitutionMetric, "Understat" | "Oracle Academy"]> = [
    ["team_xG", "Understat"],
    ["team_xGA", "Understat"],
    ["goals_scored", "Oracle Academy"],
    ["goals_conceded", "Oracle Academy"],
    ["corner_average_per_game", "Oracle Academy"],
  ];
  const observations = (["home", "away"] as const).flatMap((side: ConstitutionSide) =>
    specs.map(([metric, source], index): CanonicalMetricObservation => {
      const rolling = source === "Understat";
      const basis = rolling ? "rolling_average" as const : "historical_average" as const;
      return {
        metric,
        value: 1 + index * 0.25 + (side === "away" ? 0.1 : 0),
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
          // Academy's query timestamp is exactly the replay cutoff; its source
          // rows were already strictly earlier. Understat must be earlier.
          timestamp: rolling ? "2025-01-01T14:00:00.000Z" : PREDICTION_AT,
          as_of_date: "2024-12-30",
          measurement_basis: basis,
          sample_size: 3,
          fetch_method: rolling ? "python_scraper" : "local_dataset",
        },
      } as CanonicalMetricObservation;
    }));
  return { ...fixture, pre_match_observations: observations };
}

function quotesFor(fixture: HistoricalFixture): HistoricalOddsQuote[] {
  const selections = ["Home", "Draw", "Away"] as const;
  const odds = [2, 3, 4] as const;
  const decision = selections.map((selection, index): HistoricalOddsQuote => ({
    fixture_id: fixture.id,
    phase: "decision",
    observed_at: PREDICTION_AT,
    timestamp_basis: "inferred-decision-cutoff",
    market_label: "h2h",
    selection,
    line: null,
    decimal_odds: odds[index]!,
    source: "synthetic test",
    bookmaker: "TestBook",
  }));
  const closing = selections.map((selection, index): HistoricalOddsQuote => ({
    ...decision[index]!,
    phase: "closing",
    observed_at: KICKOFF_AT,
    timestamp_basis: "inferred-pre-kickoff-close",
    decimal_odds: odds[index]! + 1,
  }));
  return [...decision, ...closing];
}

describe("Constitution-Guarded causal features", () => {
  it("accepts the complete point-in-time feature set and same-book decision line", () => {
    const fixture = makeFixture();
    const features = extractConstitutionFeatures(fixture, quotesFor(fixture));
    expect(features).not.toBeNull();
    expect(features?.values).toHaveLength(13);
    expect(features?.observationAudit).toHaveLength(10);
    expect(features?.market.bookmaker).toBe("TestBook");
    expect(constitutionCausalViolations(fixture, features!)).toEqual([]);
  });

  it("rejects a late Academy observation instead of using it", () => {
    const fixture = makeFixture();
    fixture.pre_match_observations = fixture.pre_match_observations!.map((observation) =>
      observation.provenance.source_name === "Oracle Academy" &&
      observation.subject.home_away_orientation === "home" &&
      observation.metric === "goals_scored"
        ? { ...observation, provenance: { ...observation.provenance, timestamp: "2025-01-01T14:31:00.000Z" } }
        : observation);
    expect(extractConstitutionFeatures(fixture, quotesFor(fixture))).toBeNull();
  });

  it("rejects a late duplicate even when a valid copy is present", () => {
    const fixture = makeFixture();
    const original = fixture.pre_match_observations![0]!;
    fixture.pre_match_observations!.push({
      ...original,
      provenance: { ...original.provenance, timestamp: "2025-01-01T14:31:00.000Z" },
    } as CanonicalMetricObservation);
    expect(extractConstitutionFeatures(fixture, quotesFor(fixture))).toBeNull();
  });

  it("rejects closing-only odds and duplicate team observations", () => {
    const fixture = makeFixture();
    const closingOnly = quotesFor(fixture).filter((quote) => quote.phase === "closing");
    expect(extractConstitutionFeatures(fixture, closingOnly)).toBeNull();
    fixture.pre_match_observations!.push(fixture.pre_match_observations![0]!);
    expect(extractConstitutionFeatures(fixture, quotesFor(fixture))).toBeNull();
  });

  it("emits diagnostic issues without changing fail-closed extraction", () => {
    const fixture = makeFixture();
    const issues: string[] = [];
    const closingOnly = quotesFor(fixture).filter((quote) => quote.phase === "closing");
    expect(extractConstitutionFeatures(fixture, closingOnly, (issue) => issues.push(issue))).toBeNull();
    expect(issues).toContain("no_complete_same_book_decision_line");

    issues.length = 0;
    fixture.pre_match_observations!.push(fixture.pre_match_observations![0]!);
    expect(extractConstitutionFeatures(fixture, quotesFor(fixture), (issue) => issues.push(issue))).toBeNull();
    expect(issues).toContain("ambiguous_home_team_xG");
  });
});
