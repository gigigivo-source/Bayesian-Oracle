import { describe, expect, it } from "vitest";
import { impliedProbabilities, type Actual, type Prediction } from "../v4-predictor";
import type { ArchivedDecisionMarket } from "./v6Archive";
import { runV6Replay, type V6ReplayRow } from "./v6Replay";
import { runV7Replay } from "./v7Replay";

const ODDS = { home: 1.5, draw: 4, away: 6 };

function prediction(score: string): Prediction {
  return { Match: "fixture", Category: "legacy", Prediction: score, Target_Pts: 20 };
}

function market(fixtureId: string): ArchivedDecisionMarket {
  const probabilities = impliedProbabilities(ODDS);
  if (!probabilities) throw new Error("test odds must be valid");
  return {
    fixtureId,
    bookmaker: "Bet365",
    odds: { ...ODDS },
    probabilities,
    overround: 1 / ODDS.home + 1 / ODDS.draw + 1 / ODDS.away,
    observedAt: "2020-01-02T14:30:00.000Z",
    timestampBasis: "inferred-decision-cutoff",
    source: "test feed",
  };
}

function row(
  id: string,
  actual: Actual,
  legacy: string,
  xg: [number | null, number | null] = [0, 0],
  withMarket = true,
): V6ReplayRow {
  return {
    id,
    home: "Arsenal",
    away: "Chelsea",
    kickoffAt: "2020-01-02T15:00:00.000Z",
    actual,
    homeXg: xg[0],
    awayXg: xg[1],
    legacyPrediction: prediction(legacy),
    v6Market: withMarket ? market(id) : null,
  };
}

describe("V7 four-arm replay", () => {
  it("scores V7 on the V6 eligible rows and autopsies both gained and lost outcomes", () => {
    const rows = [
      row("rescued-draw", [1, 1], "0-0", [0.5, 0.5]),
      row("rescued-home-lost", [1, 0], "1-0", [0.5, 0.5]),
      row("outside-window", [2, 1], "2-1", [1.7, 0.8]),
      row("missing-market", [1, 0], "1-0", [0.5, 0.5], false),
      row("missing-xg", [1, 0], "1-0", [null, null]),
    ];
    const base = runV6Replay(rows);
    const report = runV7Replay(rows);

    expect(report.fixtures).toBe(5);
    expect(report.eligibleFixtures).toBe(3);
    expect(report.skippedByReason).toEqual({
      bookmaker_1x2_unavailable: 1,
      pre_match_xg_unavailable: 1,
    });
    expect(report.v6).toEqual(base.v6);
    expect(report.v7.fixtures).toBe(report.eligibleFixtures);
    expect(report.v7DrawRescueApplied).toBe(2);
    expect(report.v7DrawOutcomeRescued).toBe(2);
    expect(report.v7SafetyNetDrawApplied).toBe(2);
    expect(report.autopsy.drawRescue).toMatchObject({
      activated: 2,
      outcomeRescued: 2,
      correctRescues: 1,
      actualDrawsRescued: 1,
      outcomeGainedVsV6: 1,
      outcomeLostVsV6: 1,
      homeCorrectBefore: 2,
      homeCorrectAfter: 1,
    });
    expect(report.autopsy.byActualOutcome.D).toMatchObject({
      fixtures: 1,
      v6Correct: 0,
      v7Correct: 1,
    });
    expect(report.autopsy.outcomeMatrix.D.D).toBe(1);
    expect(report.scored.find((item) => item.row.id === "outside-window")?.v7.scoreline)
      .toBe(report.scored.find((item) => item.row.id === "outside-window")?.v6.scoreline);
    expect(report.comparisons.v6V7.fixtures).toBe(3);
    expect(report.outcomeComparisons.v6V7.fixtures).toBe(3);
  });

  it("does not score a row when the archived market belongs to another fixture", () => {
    const input = row("right", [1, 1], "0-0", [0.5, 0.5]);
    input.v6Market = market("another-fixture");
    const report = runV7Replay([input]);
    expect(report.eligibleFixtures).toBe(0);
    expect(report.skippedByReason).toEqual({ bookmaker_1x2_unavailable: 1 });
    expect(report.v7.fixtures).toBe(0);
  });
});
