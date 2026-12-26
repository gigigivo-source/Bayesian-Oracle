import { describe, expect, it } from "vitest";
import type { RealEngineInputs } from "@/lib/engine";
import type { FixtureLite } from "@/lib/espn";
import type { RealBookOdds } from "@/lib/va/realOddsFetcher";
import {
  v6MarketsFromRows,
  v6XgFromCanonicalStats,
  v6XgPairsBeforeKickoff,
  V6_LIVE_ODDS_TIMESTAMP_BASIS,
  type V6MarketDiagnostics,
} from "./v6-predictor-server";

const KICKOFF = "2020-01-02T15:00:00.000Z";
const OBSERVED = new Date("2020-01-02T14:30:00.000Z");
const NAMES = [{ home: "Arsenal", away: "Chelsea" }];

function fixture(state: "pre" | "post" = "pre", date = KICKOFF): FixtureLite {
  return { id: "fixture", date, state } as FixtureLite;
}

function quote(selection: "Home" | "Draw" | "Away", odds: number): RealBookOdds {
  return {
    fixtureHome: "Arsenal",
    fixtureAway: "Chelsea",
    fixtureKickoff: KICKOFF,
    bookmaker: "Bet365",
    marketLabel: "h2h",
    line: null,
    selection,
    odds,
  };
}

function rows(): RealBookOdds[] {
  return [quote("Home", 1.5), quote("Draw", 4), quote("Away", 6)];
}

describe("V6 live market adapter", () => {
  it("timestamps a complete response line and de-vigs it", () => {
    const [market] = v6MarketsFromRows(rows(), [fixture()], NAMES, OBSERVED);
    expect(market).toMatchObject({
      home: 1.5,
      draw: 4,
      away: 6,
      bookmaker: "Bet365",
      observedAt: OBSERVED.toISOString(),
      timestampBasis: V6_LIVE_ODDS_TIMESTAMP_BASIS,
    });
    expect(market?.probabilities.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12);
  });

  it("skips an incomplete book and reports the complete book used", () => {
    const diagnostics: V6MarketDiagnostics[] = [];
    const incomplete = [{ ...quote("Home", 1.5), bookmaker: "Incomplete Book" }];
    const [market] = v6MarketsFromRows(
      [...incomplete, ...rows()],
      [fixture()],
      NAMES,
      OBSERVED,
      OBSERVED,
      diagnostics,
    );

    expect(market?.bookmaker).toBe("Bet365");
    expect(diagnostics[0]).toMatchObject({
      selectedBookmaker: "Bet365",
      skippedBookmakers: [{
        bookmaker: "Incomplete Book",
        reason: "incomplete_h2h",
        missingSelections: ["draw", "away"],
      }],
    });
  });

  it("keeps the strict overround gate while falling back to another complete book", () => {
    const diagnostics: V6MarketDiagnostics[] = [];
    const highOverround = rows().map((row) => ({
      ...row,
      bookmaker: "High Overround",
      odds: row.selection === "Away" ? 1.2 : 4,
    }));
    const [market] = v6MarketsFromRows(
      [...highOverround, ...rows()],
      [fixture()],
      NAMES,
      OBSERVED,
      OBSERVED,
      diagnostics,
    );

    expect(market?.bookmaker).toBe("Bet365");
    expect(diagnostics[0]).toMatchObject({
      selectedBookmaker: "Bet365",
      skippedBookmakers: [{ bookmaker: "High Overround", reason: "overround_out_of_range" }],
    });
  });

  it("fails closed for started, post, incomplete, or wrong-fixture rows", () => {
    expect(v6MarketsFromRows(rows(), [fixture("post")], NAMES, OBSERVED)[0]).toBeNull();
    expect(v6MarketsFromRows(rows(), [fixture("pre", "2020-01-02T14:00:00.000Z")], NAMES, OBSERVED)[0]).toBeNull();
    expect(v6MarketsFromRows(rows().slice(0, 2), [fixture()], NAMES, OBSERVED)[0]).toBeNull();
    const wrongKickoff = rows().map((row) => ({ ...row, fixtureKickoff: "2020-01-03T15:00:00.000Z" }));
    expect(v6MarketsFromRows(wrongKickoff, [fixture()], NAMES, OBSERVED)[0]).toBeNull();
    expect(v6MarketsFromRows([...rows(), quote("Home", 9)], [fixture()], NAMES, OBSERVED)[0]).toBeNull();
    expect(v6MarketsFromRows(rows().map((row) => ({ ...row, bookmaker: "Consensus" })), [fixture()], NAMES, OBSERVED)[0]).toBeNull();
    expect(v6MarketsFromRows([], [fixture()], NAMES, OBSERVED)[0]).toBeNull();
  });

  it("rechecks kickoff after a slow canonical stats load", () => {
    const pairs = v6XgPairsBeforeKickoff(
      [fixture(), fixture("pre", "2020-01-02T14:00:00.000Z"), fixture("post")],
      [[1.4, 0.8], [1.4, 0.8], [1.4, 0.8]],
      OBSERVED,
    );
    expect(pairs).toEqual([[1.4, 0.8], null, null]);
    expect(v6XgPairsBeforeKickoff([fixture()], [[Number.NaN, 0.8]], OBSERVED)).toEqual([null]);
  });

  it("uses only a complete canonical xG pair", () => {
    const inputs = { stats: { home: { xg: 1.4 }, away: { xg: 0.8 } } } as RealEngineInputs;
    expect(v6XgFromCanonicalStats(inputs)).toEqual([1.4, 0.8]);
    expect(v6XgFromCanonicalStats({ stats: { home: { xg: 1.4 }, away: {} } } as RealEngineInputs)).toBeNull();
  });
});
