import {
  ingestHistoricalDataset,
  type HistoricalBacktestDataset,
} from "./ingestion";
import type { BacktestPredictionAdapter } from "./replay";

function isoAt(offsetMinutes: number, fixtureIndex: number): string {
  const kickoff = Date.UTC(2025, 0, 1 + fixtureIndex, 18, 0, 0);
  return new Date(kickoff + offsetMinutes * 60_000).toISOString();
}

/** Deterministic, explicitly synthetic fixture/odds/result data for mechanics demos. */
export function createMockedBacktestDataset(fixtureCount = 100): HistoricalBacktestDataset {
  if (!Number.isInteger(fixtureCount) || fixtureCount < 0) {
    throw new Error("fixtureCount must be a non-negative integer.");
  }

  const fixtures: HistoricalBacktestDataset["fixtures"] = [];
  const odds: HistoricalBacktestDataset["odds"] = [];
  const results: HistoricalBacktestDataset["results"] = [];

  for (let index = 0; index < fixtureCount; index += 1) {
    const id = `synthetic-${String(index + 1).padStart(3, "0")}`;
    const kickoffAt = isoAt(0, index);
    const predictionAt = isoAt(-30, index);
    const asOf = isoAt(-120, index);
    const homeTeam = `Home FC ${index + 1}`;
    const awayTeam = `Away FC ${index + 1}`;
    fixtures.push({
      id,
      league_slug: "eng.1",
      league_name: "Synthetic Demo League",
      kickoff_at: kickoffAt,
      prediction_at: predictionAt,
      home_team: homeTeam,
      away_team: awayTeam,
      neutral_site: false,
      pre_match_stats: {
        as_of: asOf,
        sample_size: 5,
        home: {
          team_xg: 1.55,
          team_xga: 1.02,
          goals_scored: 1.6,
          goals_conceded: 1.0,
          corners_per_game: 5.4,
        },
        away: {
          team_xg: 1.2,
          team_xga: 1.25,
          goals_scored: 1.1,
          goals_conceded: 1.3,
          corners_per_game: 4.8,
        },
      },
    });
    odds.push(
      {
        fixture_id: id,
        phase: "decision",
        observed_at: isoAt(-45, index),
        market_label: "h2h",
        selection: "Home",
        line: null,
        decimal_odds: 2.1,
        source: "Synthetic demo feed",
        bookmaker: "Synthetic demo book",
      },
      {
        fixture_id: id,
        phase: "closing",
        observed_at: isoAt(-1, index),
        market_label: "h2h",
        selection: "Home",
        line: null,
        decimal_odds: 2,
        source: "Synthetic demo feed",
        bookmaker: "Synthetic demo book",
      },
    );
    results.push({
      fixture_id: id,
      home_score: index < Math.round(fixtureCount * 0.55) ? 1 : 0,
      away_score: index < Math.round(fixtureCount * 0.55) ? 0 : 1,
    });
  }

  return ingestHistoricalDataset({ fixtures, odds, results });
}

/** A deliberately synthetic pick stream; never an Oracle qualification claim. */
export const syntheticDemoPredictionAdapter: BacktestPredictionAdapter = ({ fixture }) => ({
  qualification: {
    status: "betting-qualified",
    reason: "Synthetic demo status used only to exercise backtest settlement mechanics.",
  },
  top10: [{
    id: `synthetic-home-win-${fixture.id}`,
    name: "Match Result (1X2)",
    family: "Match Result",
    selection: `${fixture.home_team} Win`,
    rejected: false,
    qualification: {
      status: "betting-qualified",
      reason: "Synthetic demo pick; not a live or historical Oracle recommendation.",
    },
  }],
});
