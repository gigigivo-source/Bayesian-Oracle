import { describe, expect, it } from "vitest";
import { impliedProbabilities, type Actual, type Prediction } from "../v4-predictor";
import type { ArchivedDecisionMarket } from "./v6Archive";
import { runV6Replay, type V6ReplayRow } from "./v6Replay";
import { runGlobalEpReplay } from "./globalEpReplay";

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
  xg: [number | null, number | null],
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

describe("Global-EP replay", () => {
  it("uses V6 eligibility and autopsies both outcome gains and losses", () => {
    const rows = [
      row("global-gain", [1, 0], "1-0", [0.2, 1]),
      row("global-loss", [0, 1], "0-1", [0.2, 1]),
      row("same-pick", [1, 0], "1-0", [0.5, 0.5]),
      row("missing-market", [1, 0], "1-0", [0.2, 1], false),
      row("missing-xg", [1, 0], "1-0", [null, null]),
    ];
    const base = runV6Replay(rows);
    const report = runGlobalEpReplay(rows);

    expect(report.fixtures).toBe(5);
    expect(report.eligibleFixtures).toBe(3);
    expect(report.skippedByReason).toEqual({
      bookmaker_1x2_unavailable: 1,
      pre_match_xg_unavailable: 1,
    });
    expect(report.v6).toEqual(base.v6);
    expect(report.globalEp).toMatchObject({
      fixtures: 3,
      totalPoints: 40,
      exactHits: 2,
      outcomeOnlyHits: 0,
      misses: 1,
      correctOutcomes: 2,
    });
    expect(report.autopsy.changesFromV6).toMatchObject({
      outcomeChanged: 2,
      exactChanged: 2,
      bothChanged: 2,
      outcomeGained: 1,
      outcomeLost: 1,
      homeCorrectBefore: 1,
      homeCorrectAfter: 2,
      awayCorrectBefore: 1,
      awayCorrectAfter: 0,
    });
    expect(report.autopsy.globalEpVsV6).toMatchObject({
      better: 1,
      worse: 1,
      unchanged: 1,
      pointsDifference: 0,
    });
    expect(report.comparisons.v6GlobalEp.meanDifference).toBe(0);
    expect(report.outcomeComparisons.v6GlobalEp.mcNemarPValue).toBe(1);
    expect(report.exactComparisons.v6GlobalEp).toMatchObject({
      fixtures: 3,
      firstOnlyExact: 1,
      secondOnlyExact: 1,
      differenceExactHits: 0,
      mcNemarPValue: 1,
    });
    expect(report.autopsy.byActualOutcome.H).toMatchObject({
      fixtures: 2,
      v6Correct: 1,
      globalEpCorrect: 2,
    });
    expect(report.autopsy.byActualOutcome.A).toMatchObject({
      fixtures: 1,
      v6Correct: 1,
      globalEpCorrect: 0,
    });
    expect(report.scored.find((item) => item.row.id === "global-gain")?.globalEpPrediction.Prediction).toBe("1-0");
    expect(report.scored.find((item) => item.row.id === "global-loss")?.globalEpPrediction.Prediction).toBe("1-0");
  });

  it("does not score a row when the archived market belongs to another fixture", () => {
    const input = row("right", [1, 0], "1-0", [0.2, 1]);
    input.v6Market = market("another-fixture");
    const report = runGlobalEpReplay([input]);
    expect(report.eligibleFixtures).toBe(0);
    expect(report.skippedByReason).toEqual({ bookmaker_1x2_unavailable: 1 });
    expect(report.globalEp.fixtures).toBe(0);
  });
});
