import { describe, expect, it, vi } from "vitest";
import { BOTTOM_5, CHAOS_DRAW_MAX_XG_GAP, CHAOS_TEAMS, CHAOS_VISITOR_XG_EDGE, MID_DEADLOCK_MAX_XG_GAP, MID_FAVOURITE_BIG_WIN_XG, MID_TABLE, STANDARD_AWAY_DRAW_MAX_XG_GAP, STANDARD_BLOWOUT_GAP, STANDARD_DRAW_XG, TOP4_DERBY_AWAY_TOLERANCE, TOP4_DERBY_MAX_AWAY_EDGE, TOP4_DERBY_MIN_XG_EDGE, TOP_4, blowoutGoals, buildPredictions, calculateScore, generateV2Predictions, generateGlobalEvPredictions, globalEvExpectedValue, pickGlobalEv, HistoricalLambdaUnavailableError, getScorelineOutcome, isScoreline, translateTeamName, LEGACY_V4_CONFIG, V4_LIVE_CONFIG, americanToDecimal, applyMarketBlend, MARKET_BLEND_CONFIG, impliedProbabilities, type TeamForm, type XgPair } from "@/lib/v4-predictor";
import { buildFormTable, createMatchXgResolver } from "@/lib/v4-predictor-server";
import { dixonColesGrid, dixonColesTau } from "@/lib/data/dixonColes";

describe("V2 team classifications", () => {
  it("exports the exact hardcoded V2 team arrays", () => {
    expect(TOP_4).toEqual(["Arsenal", "Liverpool", "Man City", "Brighton"]);
    expect(MID_TABLE).toEqual([
      "Fulham",
      "Brentford",
      "Everton",
      "Leeds",
      "Crystal Palace",
      "Newcastle",
      "Aston Villa",
    ]);
    expect(BOTTOM_5).toEqual(["Coventry", "Ipswich", "Sunderland", "Burnley"]);
    expect(CHAOS_TEAMS).toEqual(["Chelsea", "Man Utd", "Spurs"]);
  });

  it("normalizes ESPN, OpenFootball, and short club names", () => {
    expect(translateTeamName("Manchester City FC")).toBe("Man City");
    expect(translateTeamName("Manchester United FC")).toBe("Man Utd");
    expect(translateTeamName("Man United")).toBe("Man Utd");
    expect(translateTeamName("Tottenham Hotspur FC")).toBe("Spurs");
    expect(translateTeamName("Tottenham")).toBe("Spurs");
    expect(translateTeamName("Brighton & Hove Albion FC")).toBe("Brighton");
    expect(translateTeamName("Hull City AFC")).toBe("Hull");
    expect(translateTeamName("Sunderland AFC")).toBe("Sunderland");
    expect(translateTeamName("AFC Bournemouth")).toBe("Bournemouth");
    expect(translateTeamName("Nottingham Forest FC")).toBe("Nott'm Forest");
  });
});

describe("generateV2Predictions — V2 Strict 3-Snipe System", () => {
  it("enforces max 1 Fortress, max 2 Deadlocks, max 3 Snipes total, and skips Elite Away when 2 Deadlocks exist", () => {
    const predictions = generateV2Predictions([
      { home: "Crystal Palace", away: "Liverpool" }, // Elite Away candidate (blocked by 2 Deadlocks)
      { home: "Arsenal", away: "Coventry" },         // Fortress #1 -> SNIPE: Home Fortress (2-0)
      { home: "Man City", away: "Ipswich" },         // Fortress #2 -> LOCK: Smart Top 4 Home (2-0)
      { home: "Fulham", away: "Brentford" },         // Deadlock #1 -> SNIPE: Mid-Table Deadlock (1-1)
      { home: "Everton", away: "Leeds" },            // Deadlock #2 -> SNIPE: Mid-Table Deadlock (1-1)
      { home: "Newcastle", away: "Aston Villa" },    // Deadlock #3 -> LOCK: Standard Home (1-0)
    ]);

    expect(predictions).toEqual([
      { Match: "Crystal Palace vs Liverpool", Category: "LOCK: Standard Away", Prediction: "0-1", Target_Pts: 10 },
      { Match: "Arsenal vs Coventry", Category: "SNIPE: Home Fortress", Prediction: "2-0", Target_Pts: 20 },
      { Match: "Man City vs Ipswich", Category: "LOCK: Smart Top 4 Home", Prediction: "2-0", Target_Pts: 10 },
      { Match: "Fulham vs Brentford", Category: "SNIPE: Mid-Table Deadlock", Prediction: "1-1", Target_Pts: 20 },
      { Match: "Everton vs Leeds", Category: "SNIPE: Mid-Table Deadlock", Prediction: "1-1", Target_Pts: 20 },
      { Match: "Newcastle vs Aston Villa", Category: "LOCK: Standard Home", Prediction: "1-0", Target_Pts: 10 },
    ]);
    expect(predictions.filter((p) => p.Category.startsWith("SNIPE:"))).toHaveLength(3);
  });

  it("uses Snipe 3 Alternative (Elite Away 0-1) when fewer than 2 Mid-Table Deadlocks exist", () => {
    const predictions = generateV2Predictions([
      ["Arsenal", "Coventry"],       // Snipe 1: Home Fortress -> 2-0
      ["Fulham", "Brentford"],       // Snipe 2: Mid-Table Deadlock -> 1-1
      ["Nott'm Forest", "Man City"], // Snipe 3 Alternative: Elite Away -> 0-1
      ["Crystal Palace", "Brighton"],// 4th snipe candidate -> LOCK: Standard Away -> 0-1
    ]);

    expect(predictions).toEqual([
      { Match: "Arsenal vs Coventry", Category: "SNIPE: Home Fortress", Prediction: "2-0", Target_Pts: 20 },
      { Match: "Fulham vs Brentford", Category: "SNIPE: Mid-Table Deadlock", Prediction: "1-1", Target_Pts: 20 },
      { Match: "Nott'm Forest vs Man City", Category: "SNIPE: Elite Away", Prediction: "0-1", Target_Pts: 20 },
      { Match: "Crystal Palace vs Brighton", Category: "LOCK: Standard Away", Prediction: "0-1", Target_Pts: 10 },
    ]);
  });

  it("permanently bans Chaos teams from Snipes and never predicts 2-2", () => {
    const predictions = generateV2Predictions([
      { home: "Arsenal", away: "Chelsea" }, // Top 4 Home vs Chaos -> 2-1
      { home: "Man Utd", away: "Man City" },// Chaos Home vs Top 4 Away -> 1-2
      { home: "Chelsea", away: "Spurs" },   // Chaos vs Chaos, no xG -> 1-1 (NEVER 2-2)
      { home: "Spurs", away: "Coventry" },  // Chaos at Home -> 2-1 (banned from Snipe)
      { home: "Everton", away: "Man Utd" }, // Chaos Away, no xG edge -> 1-1
    ]);

    for (const p of predictions) {
      expect(p.Category).toBe("LOCK: Chaos Rule");
      expect(p.Prediction).not.toBe("2-2");
      expect(p.Target_Pts).toBe(10);
    }
    expect(predictions.map((p) => p.Prediction)).toEqual(["2-1", "1-2", "1-1", "2-1", "1-1"]);
  });

  it("applies Smart Top 4 Home, Mid vs Bottom, and Standard Default Lock rules", () => {
    const predictions = generateV2Predictions([
      { home: "Liverpool", away: "Everton" },       // Smart Top 4 Home -> 2-0
      { home: "Liverpool", away: "Brighton" },      // Top 4 Home vs Top 4 -> 2-0
      { home: "Aston Villa", away: "Sunderland" },  // Mid Home vs Bottom 5 -> 2-1
      { home: "Coventry", away: "Fulham" },         // Bottom 5 vs Mid -> 0-1
      { home: "Bournemouth", away: "Sunderland" },  // Standard vs Bottom 5 -> 1-0
      { home: "Bournemouth", away: "Nott'm Forest" }, // Standard vs Standard -> 1-0
    ]);

    expect(predictions).toEqual([
      { Match: "Liverpool vs Everton", Category: "LOCK: Smart Top 4 Home", Prediction: "2-0", Target_Pts: 10 },
      { Match: "Liverpool vs Brighton", Category: "LOCK: Smart Top 4 Home", Prediction: "2-0", Target_Pts: 10 },
      { Match: "Aston Villa vs Sunderland", Category: "LOCK: Mid vs Bottom", Prediction: "2-1", Target_Pts: 10 },
      { Match: "Coventry vs Fulham", Category: "LOCK: Standard Away", Prediction: "0-1", Target_Pts: 10 },
      { Match: "Bournemouth vs Sunderland", Category: "LOCK: Standard Home", Prediction: "1-0", Target_Pts: 10 },
      { Match: "Bournemouth vs Nott'm Forest", Category: "LOCK: Standard Home", Prediction: "1-0", Target_Pts: 10 },
    ]);
  });

  it("Chaos Rule — the higher-xG side wins past the draw band, at home or away", () => {
    const slate: Array<[string, string]> = [
      ["Man Utd", "Ipswich"],      // Chaos home, clearly better -> 2-1
      ["Chelsea", "Hull"],         // Chaos home the Engine rates worse -> 1-1 (MW4 guard)
      ["Spurs", "Crystal Palace"], // Chaos home, small edge -> 2-1 (MW9 fix)
      ["Fulham", "Man Utd"],       // Chaos away, 0.10 gap -> 1-1 (MW5 exact)
      ["Coventry", "Chelsea"],     // Chaos away, big edge -> 1-2
      ["Hull", "Man Utd"],         // Chaos away, home side 0.20 better -> 2-1 (MW1 fix)
      ["Everton", "Chelsea"],      // Chaos away, 0.21 better -> 1-2 (MW7 fix)
      ["Chelsea", "Man Utd"],      // both Chaos, 0.40 gap -> 2-1 (MW9 fix)
      ["Man Utd", "Spurs"],        // both Chaos, dead heat -> 1-1
      ["Chelsea", "Brighton"],     // Chaos home vs Top 4 away -> 1-2 (Top 4 precedence)
    ];
    const xg: Record<string, XgPair> = {
      "Man Utd|Ipswich": [2.09, 1.02],
      "Chelsea|Hull": [0.81, 1.12],
      "Spurs|Crystal Palace": [1.59, 1.33],
      "Fulham|Man Utd": [1.47, 1.37],
      "Coventry|Chelsea": [0.9, 1.9],
      "Hull|Man Utd": [1.51, 1.31],
      "Everton|Chelsea": [1.15, 1.36],
      "Chelsea|Man Utd": [1.58, 1.18],
      "Man Utd|Spurs": [1.5, 1.45],
      "Chelsea|Brighton": [1.67, 1.36],
    };

    const predictions = generateV2Predictions(slate, (_i, home, away) => xg[`${home}|${away}`] ?? null);

    expect(predictions.map((p) => p.Category)).toEqual(Array(10).fill("LOCK: Chaos Rule"));
    expect(predictions.map((p) => p.Prediction)).toEqual([
      "2-1", "1-1", "2-1", "1-1", "1-2", "2-1", "1-2", "2-1", "1-1", "1-2",
    ]);
    // Every pick keeps the outcome the rule locked, and 2-2 stays banned.
    expect(predictions.map((p) => getScorelineOutcome(p.Prediction))).toEqual([
      "H", "D", "H", "D", "A", "H", "A", "H", "D", "A",
    ]);
    expect(predictions.some((p) => p.Prediction === "2-2")).toBe(false);
  });

  it("Chaos Rule — flat defaults when no xG model is supplied: 2-1 at home, 1-1 away or both Chaos", () => {
    const predictions = generateV2Predictions([
      ["Man Utd", "Ipswich"],     // Chaos home -> 2-1
      ["Sheffield Utd", "Spurs"], // Chaos away, no edge available -> 1-1
      ["Chelsea", "Man Utd"],     // both Chaos, no gap to test -> 1-1
    ]);
    expect(predictions.map((p) => p.Prediction)).toEqual(["2-1", "1-1", "1-1"]);
  });

  it("Chaos Rule — the draw band is exactly CHAOS_DRAW_MAX_XG_GAP for a Chaos side away and for two Chaos sides", () => {
    // 1.5 +/- gap/2 keeps both sides near the middle of the grid where the
    // attack/defence rounding cannot drift a fixture across a threshold.
    // Positive gap = the home side is rated better.
    const at = (home: string, away: string) => (gap: number) =>
      generateV2Predictions([[home, away]], () => [1.5 + gap / 2, 1.5 - gap / 2])[0].Prediction;

    for (const fixture of [at("Coventry", "Chelsea"), at("Chelsea", "Man Utd")]) {
      expect(fixture(0)).toBe("1-1");
      expect(fixture(CHAOS_DRAW_MAX_XG_GAP - 0.02)).toBe("1-1");
      expect(fixture(-(CHAOS_DRAW_MAX_XG_GAP - 0.02))).toBe("1-1");
      expect(fixture(CHAOS_DRAW_MAX_XG_GAP + 0.02)).toBe("2-1");
      expect(fixture(-(CHAOS_DRAW_MAX_XG_GAP + 0.02))).toBe("1-2");
    }

    // The window the band is fitted to: MW5 Brentford 3-0 Chelsea must leave the
    // draw, MW3 Nott'm Forest 0-0 Spurs and MW5 Fulham 1-1 Man Utd must stay.
    expect(generateV2Predictions([["Brentford", "Chelsea"]], () => [1.715, 1.562])[0].Prediction).toBe("2-1");
    expect(generateV2Predictions([["Nott'm Forest", "Spurs"]], () => [1.358, 1.493])[0].Prediction).toBe("1-1");
    expect(generateV2Predictions([["Fulham", "Man Utd"]], () => [1.473, 1.367])[0].Prediction).toBe("1-1");
  });

  it("Chaos Rule — a Chaos host wins past the draw band, but its visitor needs CHAOS_VISITOR_XG_EDGE for 1-2", () => {
    // Positive gap = the Chaos host is rated better.
    const homeAt = (gap: number) =>
      generateV2Predictions([["Spurs", "Everton"]], () => [1.5 + gap / 2, 1.5 - gap / 2])[0];

    // The host is past the band: the 2-1 win line.
    expect(homeAt(CHAOS_DRAW_MAX_XG_GAP + 0.02).Prediction).toBe("2-1");
    expect(homeAt(1.0).Prediction).toBe("2-1");
    // The visitor is inside the band, level, or ahead by less than its own gate: a 1-1.
    expect(homeAt(CHAOS_DRAW_MAX_XG_GAP - 0.02).Prediction).toBe("1-1");
    expect(homeAt(0).Prediction).toBe("1-1");
    expect(homeAt(-(CHAOS_DRAW_MAX_XG_GAP + 0.02)).Prediction).toBe("1-1");
    expect(homeAt(-0.31).Prediction).toBe("1-1"); // MW4 Chelsea 2-2 Hull stays a draw
    expect(homeAt(-(CHAOS_VISITOR_XG_EDGE - 0.02)).Prediction).toBe("1-1");
    // The visitor is far better: the away win.
    expect(homeAt(-(CHAOS_VISITOR_XG_EDGE + 0.02)).Prediction).toBe("1-2");
    expect(homeAt(-(CHAOS_VISITOR_XG_EDGE + 0.02)).Category).toBe("LOCK: Chaos Rule");

    // The floor guard: the visitor's gate must stay above Hull's 0.31 edge at Chelsea.
    expect(CHAOS_VISITOR_XG_EDGE).toBeGreaterThan(0.31);
    // The MW9 guardrail: Spurs 2-0 Crystal Palace is a 0.25 edge and must stay 2-1.
    expect(CHAOS_DRAW_MAX_XG_GAP).toBeLessThan(0.25);
    expect(
      generateV2Predictions([["Spurs", "Crystal Palace"]], () => [1.59, 1.33])[0].Prediction,
    ).toBe("2-1");
    // MW4 Spurs 0-0 Everton is a 0.35 Spurs edge: still a 2-1.
    expect(generateV2Predictions([["Spurs", "Everton"]], () => [1.48, 1.13])[0].Prediction).toBe("2-1");
  });

  it("Mid-Table Deadlock — the 1-1 Snipe is dropped for the favourite when xG separates the sides", () => {
    const deadlock = (homeXg: number, awayXg: number) =>
      generateV2Predictions([["Leeds", "Newcastle"]], () => [homeXg, awayXg] as XgPair)[0];

    // Tight game: the Snipe stands, at the threshold too.
    const tight = { Match: "Leeds vs Newcastle", Category: "SNIPE: Mid-Table Deadlock", Prediction: "1-1", Target_Pts: 20 };
    expect(deadlock(1.26, 1.73)).toEqual(tight); // MW4: a 0.47 away edge, actual 4-1 Leeds
    expect(deadlock(1.0 + MID_DEADLOCK_MAX_XG_GAP - 0.02, 1.0)).toEqual(tight);
    expect(generateV2Predictions([["Leeds", "Newcastle"]])[0]).toEqual(tight);

    // Clear favourite: a 10-point Lock on the favourite, home or away.
    expect(deadlock(1.2 + MID_DEADLOCK_MAX_XG_GAP + 0.02, 1.2)).toEqual({
      Match: "Leeds vs Newcastle",
      Category: "LOCK: Mid-Table Favourite",
      Prediction: "2-1",
      Target_Pts: 10,
    });
    expect(deadlock(1.2, 1.2 + MID_DEADLOCK_MAX_XG_GAP + 0.02).Prediction).toBe("1-2");
    // A heavy favourite takes the bigger win.
    expect(deadlock(MID_FAVOURITE_BIG_WIN_XG + 0.2, 1.2).Prediction).toBe("3-1");
    expect(deadlock(1.2, MID_FAVOURITE_BIG_WIN_XG + 0.2).Prediction).toBe("1-3");
  });

  it("Mid-Table Deadlock — a dropped deadlock uses no Snipe, so the slot passes down the slate", () => {
    const slate: Array<[string, string]> = [
      ["Leeds", "Newcastle"],      // 1.3 gap -> Mid-Table Favourite Lock, no Snipe used
      ["Fulham", "Brentford"],     // Deadlock 1
      ["Everton", "Aston Villa"],  // Deadlock 2
      ["Crystal Palace", "Leeds"], // third tight Mid vs Mid -> Standard Home, as before
    ];
    const xg: Record<string, XgPair> = {
      "Leeds|Newcastle": [2.4, 1.1],
      "Fulham|Brentford": [1.3, 1.2],
      "Everton|Aston Villa": [1.2, 1.3],
      "Crystal Palace|Leeds": [1.3, 1.2],
    };
    const predictions = generateV2Predictions(slate, (_i, home, away) => xg[`${home}|${away}`] ?? null);
    expect(predictions.map((p) => [p.Category, p.Prediction, p.Target_Pts])).toEqual([
      ["LOCK: Mid-Table Favourite", "2-1", 10],
      ["SNIPE: Mid-Table Deadlock", "1-1", 20],
      ["SNIPE: Mid-Table Deadlock", "1-1", 20],
      ["LOCK: Standard Home", "1-0", 10],
    ]);
  });

  it("Standard Away — a draw when the Engine cannot separate the sides, the away win otherwise", () => {
    const at = (homeXg: number, awayXg: number) =>
      generateV2Predictions([["Bournemouth", "Brentford"]], () => [homeXg, awayXg] as XgPair)[0];

    // Tight game: 1-1 (MW4 Bournemouth 2-2 Brentford, MW2 Bournemouth 1-1 Everton).
    expect(at(1.18, 1.19)).toEqual({
      Match: "Bournemouth vs Brentford",
      Category: "LOCK: Standard Away",
      Prediction: "1-1",
      Target_Pts: 10,
    });
    expect(at(1.13, 0.89).Prediction).toBe("1-1");
    expect(at(1.5 + (STANDARD_AWAY_DRAW_MAX_XG_GAP - 0.02) / 2, 1.5 - (STANDARD_AWAY_DRAW_MAX_XG_GAP - 0.02) / 2).Prediction).toBe("1-1");
    expect(at(1.5 - (STANDARD_AWAY_DRAW_MAX_XG_GAP - 0.02) / 2, 1.5 + (STANDARD_AWAY_DRAW_MAX_XG_GAP - 0.02) / 2).Prediction).toBe("1-1");
    // Tight and high-scoring on both sides: 2-2.
    expect(at(STANDARD_DRAW_XG, STANDARD_DRAW_XG + 0.1).Prediction).toBe("2-2");
    expect(at(STANDARD_DRAW_XG - 0.05, STANDARD_DRAW_XG + 0.1).Prediction).toBe("1-1");

    // Clear away edge: the away win, scored by the Correct Score hybrid.
    expect(at(1.5 - (STANDARD_AWAY_DRAW_MAX_XG_GAP + 0.02) / 2, 1.5 + (STANDARD_AWAY_DRAW_MAX_XG_GAP + 0.02) / 2).Prediction).toBe("0-1");
    expect(at(0.67, 1.68).Prediction).toBe("0-1"); // MW7 Nott'm Forest 0-1 Arsenal
    expect(at(1.03, 2.29).Prediction).toBe("1-2"); // MW10 Ipswich 1-2 Bournemouth
    // Clear home edge: the tier's away win is kept (MW1 Nott'm Forest 0-1 Leeds).
    expect(at(1.6, 1.04).Prediction).toBe("0-1");
    expect(at(1.5 + (STANDARD_AWAY_DRAW_MAX_XG_GAP + 0.02) / 2, 1.5 - (STANDARD_AWAY_DRAW_MAX_XG_GAP + 0.02) / 2).Prediction).toBe("0-1");

    // No model: the flat 0-1.
    expect(generateV2Predictions([["Bournemouth", "Brentford"]])[0].Prediction).toBe("0-1");
    // Standard Home is untouched by the draw band.
    expect(
      generateV2Predictions([["Bournemouth", "Nott'm Forest"]], () => [1.18, 1.19] as XgPair)[0],
    ).toMatchObject({ Category: "LOCK: Standard Home", Prediction: "1-0" });
  });

  it("Top 4 Derby — the flat 2-0 is dropped only when the Engine cannot separate the sides", () => {
    const slate: Array<[string, string]> = [
      ["Brighton", "Arsenal"],   // MW5: 0.86 away edge — too big to flip, actual 3-0 Brighton
      ["Liverpool", "Arsenal"],  // MW9: 0.18 away edge — coin flip, actual 0-1
      ["Man City", "Brighton"],  // MW9: home rated far better, actual 0-1
      ["Liverpool", "Man City"], // MW6: dead heat, actual 0-3
      ["Liverpool", "Brighton"], // MW8: home rated far better, actual 2-0
      ["Arsenal", "Coventry"],   // not a derby
    ];
    // The Engine's real xG for these fixtures, as the local backtest resolves it.
    const xg: Record<string, XgPair> = {
      "Brighton|Arsenal": [0.86, 1.72],
      "Liverpool|Arsenal": [1.13, 1.31],
      "Man City|Brighton": [2.65, 1.15],
      "Liverpool|Man City": [1.35, 1.32],
      "Liverpool|Brighton": [2.2, 1.17],
      "Arsenal|Coventry": [2.3, 0.9],
    };

    const predictions = generateV2Predictions(slate, (_i, home, away) => xg[`${home}|${away}`] ?? null);

    expect(predictions.map((p) => p.Category)).toEqual([
      "LOCK: Smart Top 4 Home",
      "LOCK: Smart Top 4 Home",
      "LOCK: Smart Top 4 Home",
      "LOCK: Smart Top 4 Home",
      "LOCK: Smart Top 4 Home",
      "SNIPE: Home Fortress",
    ]);
    expect(predictions.map((p) => p.Prediction)).toEqual([
      "2-0", "0-1", "2-0", "0-1", "2-0", "2-0",
    ]);
    expect(predictions.slice(0, 5).every((p) => p.Target_Pts === 10)).toBe(true);
    expect(predictions[5].Target_Pts).toBe(20);
    // The superseded unconditional-flip threshold stays documented, not applied.
    expect(TOP4_DERBY_MIN_XG_EDGE).toBeGreaterThan(TOP4_DERBY_MAX_AWAY_EDGE);
  });

  it("Top 4 Derby — the flip band is bounded by TOP4_DERBY_AWAY_TOLERANCE and TOP4_DERBY_MAX_AWAY_EDGE", () => {
    const at = (gap: number) =>
      generateV2Predictions([["Liverpool", "Arsenal"]], () => [1.5 + gap / 2, 1.5 - gap / 2])[0]
        .Prediction;

    // Home side better: the lock survives past the tolerance.
    expect(at(TOP4_DERBY_AWAY_TOLERANCE + 0.02)).toBe("2-0");
    expect(at(TOP4_DERBY_AWAY_TOLERANCE - 0.02)).toBe("0-1");
    // Away side better: the flip stops once the Engine is decisive.
    expect(at(-(TOP4_DERBY_MAX_AWAY_EDGE - 0.02))).toBe("0-1");
    expect(at(-(TOP4_DERBY_MAX_AWAY_EDGE + 0.02))).toBe("2-0");
  });

  it("Standard Lock — blowouts and the 2-2 draw only fire when xG clears the thresholds", () => {
    const slate: Array<[string, string]> = [
      ["Bournemouth", "Nott'm Forest"], // big home gap -> grid #1 3-0 (flat 1-0 not top-3)
      ["Coventry", "Bournemouth"],      // away win -> flat 0-1 kept (top-3 grid cell)
      ["Bournemouth", "Nott'm Forest"], // tight home xG -> flat 1-0 kept (top-3 grid cell)
      ["Bournemouth", "Nott'm Forest"], // moderate gap -> flat 2-1 kept (top-3 grid cell)
      ["Bournemouth", "Nott'm Forest"], // very tight -> flat 1-0 kept (top-3 grid cell)
    ];
    const pairs: XgPair[] = [
      [3.6, 1.0],
      [0.4, 2.4],
      [0.6, 2.2],
      [2.0, 1.9],
      [1.1, 1.0],
    ];

    const predictions = generateV2Predictions(slate, (i) => pairs[i]);

    expect(predictions.map((p) => p.Category)).toEqual([
      "LOCK: Standard Home",
      "LOCK: Standard Away",
      "LOCK: Standard Home",
      "LOCK: Standard Home",
      "LOCK: Standard Home",
    ]);
    expect(predictions.map((p) => p.Prediction)).toEqual(["3-0", "0-1", "1-0", "2-1", "1-0"]);
  });

  it("Standard Lock — thresholds are exclusive, and no xG restores the flat 1-0 / 0-1", () => {
    const standard = (homeXg: number, awayXg: number) =>
      generateV2Predictions([["Bournemouth", "Nott'm Forest"]], () => [homeXg, awayXg] as XgPair)[0];
    expect(standard(1.2 + STANDARD_BLOWOUT_GAP, 1.2).Prediction).toBe("2-1");
    expect(standard(1.1 + STANDARD_BLOWOUT_GAP, 1.1).Prediction).toBe("2-1");
    expect(standard(STANDARD_DRAW_XG, STANDARD_DRAW_XG).Prediction).toBe("2-1");
    expect(standard(STANDARD_DRAW_XG - 0.01, 2.0).Prediction).toBe("2-1");
    expect(generateV2Predictions([["Bournemouth", "Nott'm Forest"]])[0].Prediction).toBe("1-0");
    expect([2.9, 3.5, 4.9, 9].map(blowoutGoals)).toEqual([3, 4, 4, 4]);
  });

  it("treats a throwing or non-finite xG resolver as unavailable", () => {
    const slate: Array<[string, string]> = [["Liverpool", "Arsenal"], ["Chelsea", "Bournemouth"]];
    const throwing = generateV2Predictions(slate, () => {
      throw new Error("model down");
    });
    expect(throwing.map((p) => p.Prediction)).toEqual(["2-0", "2-1"]);

    const broken = generateV2Predictions(slate, () => [Number.NaN, 1] as XgPair);
    expect(broken.map((p) => p.Prediction)).toEqual(["2-0", "2-1"]);
  });

  it("builds an Engine attack/defence resolver that scores stronger sides higher", () => {
    const resolver = createMatchXgResolver({
      history: [
        // Arsenal batter everyone at home; Coventry lose everything.
        ...Array.from({ length: 6 }, (_, i) => ({
          homeTeam: "Arsenal FC",
          awayTeam: `Filler ${i} FC`,
          matchDate: `2026-08-${String(i + 1).padStart(2, "0")}T15:00:00Z`,
          homeGoals: 4,
          awayGoals: 0,
        })),
        ...Array.from({ length: 6 }, (_, i) => ({
          homeTeam: "Coventry City FC",
          awayTeam: `Filler ${i} FC`,
          matchDate: `2026-08-${String(i + 1).padStart(2, "0")}T15:00:00Z`,
          homeGoals: 0,
          awayGoals: 3,
        })),
      ],
      leagueSlug: "eng.1",
      onlyRelevant: false,
    });
    expect(resolver).not.toBeNull();
    const pair = resolver!(0, "Arsenal", "Coventry");
    expect(pair).not.toBeNull();
    expect(pair![0]).toBeGreaterThan(pair![1]);

    expect(createMatchXgResolver({ history: [] })).toBeNull();
  });

  it("validates scorelines, 20/10/0 scoring, and normalized global EV math", () => {
    expect(isScoreline("2-1")).toBe(true);
    expect(isScoreline("10-0")).toBe(true);
    expect(isScoreline("2-")).toBe(false);
    expect(isScoreline(undefined)).toBe(false);
    expect(["3-1", "0-0", "1-2"].map(getScorelineOutcome)).toEqual(["H", "D", "A"]);

    const preds = buildPredictions([
      { home: "Arsenal", away: "Coventry" },
      { home: "Fulham", away: "Brentford" },
      { home: "Chelsea", away: "Spurs" },
    ]);
    const [scored, total] = calculateScore(preds, [[2, 0], [2, 2], [2, 0]]);
    expect(scored.map((r) => r.Points)).toEqual([20, 10, 0]);
    expect(total).toBe(30);
    expect(scored.map((r) => r.MissReason)).toEqual([
      "—",
      "❌ MISS: Wrong Score",
      "❌ MISS: Wrong Outcome",
    ]);

    const grid = dixonColesGrid(1.4, 1.1, -0.1, 10);
    expect(grid.cells.reduce((sum, cell) => sum + cell.probability, 0)).toBeCloseTo(1, 12);
    // Crossed one-goal factors: (1,0) uses away λ; (0,1) uses home λ.
    expect(dixonColesTau(1, 0, 1.4, 1.1, -0.1)).toBeCloseTo(0.89, 12);
    expect(dixonColesTau(0, 1, 1.4, 1.1, -0.1)).toBeCloseTo(0.86, 12);
    const outcome = { H: 0, D: 0, A: 0 } as Record<"H" | "D" | "A", number>;
    for (const cell of grid.cells) {
      const side = cell.homeGoals > cell.awayGoals ? "H" : cell.homeGoals < cell.awayGoals ? "A" : "D";
      outcome[side] += cell.probability;
    }
    const bestEv = Math.max(...grid.cells.map((cell) => {
      const side = cell.homeGoals > cell.awayGoals ? "H" : cell.homeGoals < cell.awayGoals ? "A" : "D";
      return globalEvExpectedValue(cell.probability, outcome[side]);
    }));
    const pick = pickGlobalEv(1.4, 1.1);
    expect(pick?.expectedPoints).toBeCloseTo(bestEv, 12);
    expect(generateGlobalEvPredictions([{ home: "Arsenal", away: "Chelsea" }], () => [1.4, 1.1]))
      .toEqual([{ Match: "Arsenal vs Chelsea", Category: "GLOBAL EV", Prediction: pick!.scoreline, Target_Pts: 20 }]);
    expect(() => generateGlobalEvPredictions([{ home: "Arsenal", away: "Chelsea" }], null))
      .toThrow(HistoricalLambdaUnavailableError);
  });
});

describe("GET /api/v4-predictor/auto — V2 Strict 3-Snipe route", () => {
  it("fetches fixtures, uses global EV picks, and never loads the Engine", async () => {
    const fixtures = [
      {
        id: "m1",
        leagueSlug: "eng.1",
        matchweek: 8,
        date: "2026-10-24T15:00:00Z",
        state: "post" as const,
        home: { name: "Arsenal FC", score: "2", logo: "https://example.com/ars.png" },
        away: { name: "Coventry City FC", score: "0", logo: null },
      },
      {
        id: "m2",
        leagueSlug: "eng.1",
        matchweek: 8,
        date: "2026-10-24T17:30:00Z",
        state: "pre" as const,
        home: { name: "Everton FC", score: null, logo: null },
        away: { name: "Fulham FC", score: null, logo: null },
      },
      {
        id: "m3",
        leagueSlug: "eng.1",
        matchweek: 8,
        date: "2026-10-20T15:00:00Z",
        state: "post" as const,
        home: { name: "Chelsea FC", score: "2", logo: null },
        away: { name: "Tottenham Hotspur FC", score: "1", logo: null },
      },
    ];
    const fetchEspnFixturesMock = vi.fn().mockResolvedValue({
      fixtures,
      attempt: {
        source: "espn+openfootball",
        kind: "fixtures",
        ok: true,
        contributed: fixtures.length,
        detail: "week 8",
      },
    });

    vi.resetModules();
    vi.doMock("@/lib/espn", () => ({
      fetchScoreboard: vi.fn().mockResolvedValue(fixtures),
      getCurrentMatchweek: vi.fn().mockResolvedValue(8),
    }));
    vi.doMock("@/lib/v4-predictor-sources", () => ({
      fetchEspnFixtures: fetchEspnFixturesMock,
      priceFromBzzoiro: vi.fn(),
    }));
    vi.doMock("@/lib/data/historical", () => ({
      loadMatchesFromOpenfootball: vi.fn().mockResolvedValue({
        matches: [{ home: "Arsenal", away: "Chelsea", matchDate: "2026-08-01", homeGoals: 1, awayGoals: 0 }],
        notes: [],
      }),
      matchesBefore: vi.fn((matches: unknown[]) => matches),
      seasonCodes: vi.fn(() => ["2022-23", "2023-24", "2024-25", "2025-26", "2026-27"]),
    }));
    vi.doMock("@/lib/va/realOddsFetcher", () => ({
      fetchLeagueRealOdds: vi.fn().mockResolvedValue([]),
    }));
    vi.doMock("@/lib/engine", () => {
      throw new Error("Engine must not be imported by V4 route");
    });
    vi.doMock("@/lib/v4-predictor-server", () => ({
      // Deterministic xG so the route's Chaos-vs-Chaos pick is testable offline:
      // 1.8 vs 1.4 is a 0.40 gap, over CHAOS_DRAW_MAX_XG_GAP, so Chelsea win.
      createMatchXgResolver: () => () => [1.8, 1.4] as XgPair,
      // The route also builds a rolling form table. An empty table means every
      // side has no form, so Slump Detection and the Snipe xG override stay
      // dormant and this test keeps testing the rule tree alone.
      buildFormTable: () => new Map(),
      formResolverFrom: () => () => null,
    }));

    try {
      const { GET } = await import("@/app/api/v4-predictor/auto/route");
      const response = await GET(new Request("http://localhost/api/v4-predictor/auto?week=8"));
      expect(response.status).toBe(200);
      const { week, fixtures: rows } = await response.json();

      expect(fetchEspnFixturesMock).toHaveBeenCalledWith(8);
      expect(week).toBe(8);
      expect(rows).toEqual([
        {
          home: { name: "Chelsea", logo: null },
          away: { name: "Spurs", logo: null },
          state: "post",
          actual: [2, 1],
          prediction: "2-1",
          category: "GLOBAL EV",
          targetPts: 20,
          form: { home: null, away: null },
          market: null,
        },
        {
          home: { name: "Arsenal", logo: "https://example.com/ars.png" },
          away: { name: "Coventry", logo: null },
          state: "post",
          actual: [2, 0],
          prediction: "2-1",
          category: "GLOBAL EV",
          targetPts: 20,
          form: { home: null, away: null },
          market: null,
        },
        {
          home: { name: "Everton", logo: null },
          away: { name: "Fulham", logo: null },
          state: "pre",
          actual: null,
          prediction: "2-1",
          category: "GLOBAL EV",
          targetPts: 20,
          form: { home: null, away: null },
          market: null,
        },
      ]);
    } finally {
      vi.doUnmock("@/lib/espn");
      vi.doUnmock("@/lib/engine");
      vi.doUnmock("@/lib/v4-predictor-server");
      vi.doUnmock("@/lib/v4-predictor-sources");
      vi.doUnmock("@/lib/data/historical");
      vi.doUnmock("@/lib/va/realOddsFetcher");
      vi.resetModules();
    }
  }, 15_000);

  it("uses the approved live-odds order: The Odds API, Bzzoiro consensus, then ESPN", async () => {
    const fixture = {
      id: "fallback-m1",
      leagueSlug: "eng.1",
      matchweek: 8,
      date: "2026-10-24T15:00:00Z",
      state: "pre" as const,
      home: { name: "Arsenal FC", score: null, logo: null },
      away: { name: "Coventry City FC", score: null, logo: null },
      odds: { homeML: 100, drawML: 300, awayML: 400, provider: "ESPN" },
    };
    const fetchEspnFixturesMock = vi.fn().mockResolvedValue({
      fixtures: [fixture],
      attempt: {
        source: "espn+openfootball",
        kind: "fixtures",
        ok: true,
        contributed: 1,
        detail: "week 8",
      },
    });
    const fetchLeagueRealOddsMock = vi.fn().mockResolvedValue([]);
    const priceFromBzzoiroMock = vi.fn().mockResolvedValue({ home: 2.1, draw: 3.3, away: 4.2 });
    const applyMarketBlendMock = vi.fn((
      predictions: Parameters<typeof applyMarketBlend>[0],
      _odds: Parameters<typeof applyMarketBlend>[1],
    ) => [...predictions]);
    const originalBzooIroKey = process.env.BZOOIRO_KEY;
    const originalTypoKey = process.env.BZZOIRO_KEY;
    const loadOpenfootballMock = vi.fn().mockResolvedValue({
      matches: [{
        homeTeam: "Arsenal",
        awayTeam: "Chelsea",
        matchDate: "2026-08-01T00:00:00Z",
        homeGoals: 1,
        awayGoals: 0,
      }],
      notes: [],
    });
    const fetchMock = vi.fn<typeof fetch>();
    process.env.BZOOIRO_KEY = "test-key";
    delete process.env.BZZOIRO_KEY;
    vi.resetModules();
    vi.stubGlobal("fetch", fetchMock);
    vi.doMock("@/lib/v4-predictor-sources", () => ({
      fetchEspnFixtures: fetchEspnFixturesMock,
      priceFromBzzoiro: priceFromBzzoiroMock,
    }));
    vi.doMock("@/lib/va/realOddsFetcher", () => ({
      fetchLeagueRealOdds: fetchLeagueRealOddsMock,
      fixtureKickoffsMatch: (requested: Date | string, quoted: Date | string) => {
        const requestedMs = new Date(requested).getTime();
        const quotedMs = new Date(quoted).getTime();
        return Number.isFinite(requestedMs) && Number.isFinite(quotedMs) &&
          Math.abs(requestedMs - quotedMs) <= 6 * 60 * 60 * 1000;
      },
    }));
    vi.doMock("@/lib/data/historical", () => ({
      loadMatchesFromOpenfootball: loadOpenfootballMock,
      matchesBefore: vi.fn(() => []),
      seasonCodes: vi.fn(() => ["2022-23", "2023-24", "2024-25", "2025-26", "2026-27"]),
    }));
    vi.doMock("@/lib/v4-predictor-server", () => ({
      createMatchXgResolver: () => () => [1.8, 1.4] as XgPair,
      buildFormTable: () => new Map(),
      formResolverFrom: () => () => null,
    }));
    vi.doMock("@/lib/v4-predictor", async () => {
      const actual = await vi.importActual<typeof import("@/lib/v4-predictor")>("@/lib/v4-predictor");
      return {
        ...actual,
        applyMarketBlend: applyMarketBlendMock,
        MARKET_BLEND_CONFIG: { ...actual.MARKET_BLEND_CONFIG, enabled: true },
      };
    });

    try {
      const { GET } = await import("@/app/api/v4-predictor/auto/route");
      const run = async () => {
        const response = await GET(new Request("http://localhost/api/v4-predictor/auto?week=8"));
        expect(response.status).toBe(200);
        const body = await response.json();
        expect(body.fixtures[0].prediction).toBe("2-1");
        expect(body.fixtures[0].category).toBe("GLOBAL EV");
      };

      // The Odds API missed: Bzzoiro wins even though ESPN already has a price.
      await run();
      expect(fetchLeagueRealOddsMock).toHaveBeenCalledWith("eng.1", expect.any(Date));
      expect(priceFromBzzoiroMock).toHaveBeenCalledWith({
        date: fixture.date,
        home: { name: "Arsenal FC" },
        away: { name: "Coventry City FC" },
      });
      // Prices are informational only; they cannot overwrite the EV pick.
      expect(applyMarketBlendMock).not.toHaveBeenCalled();

      // A complete same-book API line outranks both Bzzoiro and ESPN.
      fetchLeagueRealOddsMock.mockResolvedValue([
        { fixtureHome: "Arsenal FC", fixtureAway: "Coventry City FC", fixtureKickoff: fixture.date, bookmaker: "Book A", marketLabel: "h2h", line: null, selection: "Home", odds: 1.9 },
        { fixtureHome: "Arsenal FC", fixtureAway: "Coventry City FC", fixtureKickoff: fixture.date, bookmaker: "Book A", marketLabel: "h2h", line: null, selection: "Draw", odds: 3.2 },
        { fixtureHome: "Arsenal FC", fixtureAway: "Coventry City FC", fixtureKickoff: fixture.date, bookmaker: "Book A", marketLabel: "h2h", line: null, selection: "Away", odds: 4.1 },
      ]);
      priceFromBzzoiroMock.mockClear();
      applyMarketBlendMock.mockClear();
      await run();
      expect(priceFromBzzoiroMock).not.toHaveBeenCalled();
      expect(applyMarketBlendMock).not.toHaveBeenCalled();

      // If both approved API and Bzzoiro lack a price, use ESPN's embedded moneyline.
      fetchLeagueRealOddsMock.mockResolvedValue([]);
      priceFromBzzoiroMock.mockResolvedValue(null);
      applyMarketBlendMock.mockClear();
      await run();
      expect(applyMarketBlendMock).not.toHaveBeenCalled();

      // Current-season form comes from OpenFootball; the route performs no
      // implicit remote CSV request for Football-Data data.
      expect(loadOpenfootballMock).toHaveBeenCalledWith("eng.1", ["2026-27"]);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock("@/lib/v4-predictor-sources");
      vi.doUnmock("@/lib/va/realOddsFetcher");
      vi.doUnmock("@/lib/data/historical");
      vi.doUnmock("@/lib/v4-predictor-server");
      vi.doUnmock("@/lib/v4-predictor");
      vi.unstubAllGlobals();
      if (originalBzooIroKey === undefined) delete process.env.BZOOIRO_KEY;
      else process.env.BZOOIRO_KEY = originalBzooIroKey;
      if (originalTypoKey === undefined) delete process.env.BZZOIRO_KEY;
      else process.env.BZZOIRO_KEY = originalTypoKey;
      vi.resetModules();
    }
  });
});

/**
 * Backtest replay (Step 3/4 of the V2 fix) — the guardrails, offline.
 *
 * Every row is a real 2026-27 fixture with the xG the Engine's attack/defence
 * model resolves from pre-kickoff history and the real final score, captured
 * from `npx tsx scripts/backtest-local.ts --detail`. Replaying a whole matchweek
 * here reproduces that script's week score without a network, so the guardrails
 * (MW5 >= 100, MW7 >= 100, MW9 >= 80, MW10 >= 90) are pinned by `npm test` too.
 *
 * `xg: null` marks a Home Fortress or Elite Away Snipe: those are pure rules and
 * never read the model. Mid-Table Deadlock rows carry their xG, because that
 * Snipe now checks the gap before it locks the 1-1.
 */
describe("V2 fix — full-matchweek backtest replay on real fixtures", () => {
  type Case = {
    home: string;
    away: string;
    xg: XgPair | null;
    actual: [number, number];
    points: number;
    prediction: string;
  };

  const scoreOf = (prediction: string, actual: [number, number]): number => {
    const [h, a] = prediction.split("-").map(Number);
    if (h === actual[0] && a === actual[1]) return 20;
    const outcome = (x: number, y: number) => (x > y ? "H" : x < y ? "A" : "D");
    return outcome(h, a) === outcome(actual[0], actual[1]) ? 10 : 0;
  };

  const replay = (cases: Case[]) => {
    const byKey = new Map(cases.map((c) => [`${c.home}|${c.away}`, c]));
    const predictions = generateV2Predictions(
      cases.map((c) => [c.home, c.away] as [string, string]),
      (_i, home, away) => byKey.get(`${home}|${away}`)?.xg ?? null,
    );
    return cases.map((c, i) => ({
      case: c,
      prediction: predictions[i].Prediction,
      points: scoreOf(predictions[i].Prediction, c.actual),
    }));
  };

  // MW1 — 70 points (was 60 before the draw-rule fix).
  const MW1: Case[] = [
    { home: "Arsenal", away: "Coventry", xg: null, actual: [3, 0], points: 10, prediction: "2-0" }, // SNIPE: Home Fortress
    { home: "Hull", away: "Man Utd", xg: [1.51, 1.31], actual: [2, 0], points: 10, prediction: "2-1" }, // LOCK: Chaos Rule
    { home: "Ipswich", away: "Sunderland", xg: [0.7, 1.6], actual: [2, 1], points: 10, prediction: "1-0" }, // LOCK: Standard Home
    { home: "Nott'm Forest", away: "Leeds", xg: [1.6, 1.04], actual: [0, 1], points: 20, prediction: "0-1" }, // LOCK: Standard Away
    { home: "Everton", away: "Crystal Palace", xg: [1.06, 1.09], actual: [2, 0], points: 0, prediction: "1-1" }, // SNIPE: Mid-Table Deadlock
    { home: "Brentford", away: "Spurs", xg: [1.86, 1.74], actual: [3, 0], points: 0, prediction: "1-1" }, // LOCK: Chaos Rule
    { home: "Man City", away: "Bournemouth", xg: [3.05, 0.98], actual: [2, 1], points: 10, prediction: "2-0" }, // LOCK: Smart Top 4 Home
    { home: "Brighton", away: "Aston Villa", xg: [1.56, 1.17], actual: [4, 0], points: 10, prediction: "2-0" }, // LOCK: Smart Top 4 Home
    { home: "Newcastle", away: "Liverpool", xg: null, actual: [2, 2], points: 0, prediction: "0-1" }, // SNIPE: Elite Away
    { home: "Fulham", away: "Chelsea", xg: [1.47, 1.5], actual: [2, 3], points: 0, prediction: "1-1" }, // LOCK: Chaos Rule
  ];

  // MW4 — 50 points (was 40 before the MW4 fix).
  const MW4: Case[] = [
    { home: "Crystal Palace", away: "Ipswich", xg: [1.75, 1.17], actual: [2, 3], points: 0, prediction: "2-1" }, // LOCK: Mid vs Bottom
    { home: "Liverpool", away: "Fulham", xg: [2.1, 0.86], actual: [0, 0], points: 0, prediction: "2-0" }, // LOCK: Smart Top 4 Home
    { home: "Aston Villa", away: "Nott'm Forest", xg: [2.12, 1.11], actual: [1, 2], points: 0, prediction: "2-1" }, // LOCK: Standard Home
    { home: "Bournemouth", away: "Brentford", xg: [1.18, 1.19], actual: [2, 2], points: 10, prediction: "1-1" }, // LOCK: Standard Away
    { home: "Chelsea", away: "Hull", xg: [0.81, 1.12], actual: [2, 2], points: 10, prediction: "1-1" }, // LOCK: Chaos Rule
    { home: "Spurs", away: "Everton", xg: [1.48, 1.13], actual: [0, 0], points: 0, prediction: "2-1" }, // LOCK: Chaos Rule
    { home: "Sunderland", away: "Arsenal", xg: null, actual: [0, 2], points: 10, prediction: "0-1" }, // SNIPE: Elite Away
    { home: "Coventry", away: "Brighton", xg: null, actual: [0, 5], points: 10, prediction: "0-1" }, // SNIPE: Elite Away
    { home: "Man Utd", away: "Man City", xg: [1.07, 1.7], actual: [0, 1], points: 10, prediction: "1-2" }, // LOCK: Chaos Rule
    { home: "Leeds", away: "Newcastle", xg: [1.26, 1.73], actual: [4, 1], points: 0, prediction: "1-1" }, // SNIPE: Mid-Table Deadlock
  ];

  // MW5 — 100 points (110 while Hull was a Bottom 5 side: Newcastle v Hull was an exact 2-1).
  const MW5: Case[] = [
    { home: "Brentford", away: "Chelsea", xg: [1.715, 1.562], actual: [3, 0], points: 10, prediction: "2-1" }, // LOCK: Chaos Rule
    { home: "Spurs", away: "Aston Villa", xg: [1.6, 1.41], actual: [2, 3], points: 0, prediction: "2-1" }, // LOCK: Chaos Rule
    { home: "Everton", away: "Ipswich", xg: [1.59, 1.17], actual: [1, 0], points: 10, prediction: "2-1" }, // LOCK: Mid vs Bottom
    { home: "Brighton", away: "Arsenal", xg: [0.86, 1.72], actual: [3, 0], points: 10, prediction: "2-0" }, // LOCK: Smart Top 4 Home
    { home: "Newcastle", away: "Hull", xg: [1.37, 1.24], actual: [2, 1], points: 10, prediction: "1-0" }, // LOCK: Standard Home
    { home: "Nott'm Forest", away: "Coventry", xg: [1.53, 0.54], actual: [0, 1], points: 0, prediction: "1-0" }, // LOCK: Standard Home
    { home: "Bournemouth", away: "Liverpool", xg: null, actual: [0, 1], points: 20, prediction: "0-1" }, // SNIPE: Elite Away
    { home: "Leeds", away: "Crystal Palace", xg: [1.35, 1.33], actual: [0, 0], points: 10, prediction: "1-1" }, // SNIPE: Mid-Table Deadlock
    { home: "Man City", away: "Sunderland", xg: null, actual: [5, 3], points: 10, prediction: "2-0" }, // SNIPE: Home Fortress
    { home: "Fulham", away: "Man Utd", xg: [1.47, 1.37], actual: [1, 1], points: 20, prediction: "1-1" }, // LOCK: Chaos Rule
  ];

  // MW7 — 120 points (110 while Hull was a Bottom 5 side: Fulham v Hull was a 2-1).
  const MW7: Case[] = [
    { home: "Everton", away: "Chelsea", xg: [1.15, 1.36], actual: [0, 2], points: 10, prediction: "1-2" }, // LOCK: Chaos Rule
    { home: "Fulham", away: "Hull", xg: [1.23, 1.44], actual: [1, 0], points: 20, prediction: "1-0" }, // LOCK: Standard Home
    { home: "Man City", away: "Ipswich", xg: null, actual: [3, 2], points: 10, prediction: "2-0" }, // SNIPE: Home Fortress
    { home: "Brentford", away: "Liverpool", xg: null, actual: [1, 2], points: 10, prediction: "0-1" }, // SNIPE: Elite Away
    { home: "Newcastle", away: "Aston Villa", xg: [1.99, 1.08], actual: [0, 1], points: 0, prediction: "1-1" }, // SNIPE: Mid-Table Deadlock
    { home: "Bournemouth", away: "Sunderland", xg: [1.28, 0.94], actual: [2, 0], points: 10, prediction: "1-0" }, // LOCK: Standard Home
    { home: "Leeds", away: "Man Utd", xg: [1.35, 1.44], actual: [1, 1], points: 20, prediction: "1-1" }, // LOCK: Chaos Rule
    { home: "Brighton", away: "Crystal Palace", xg: [1.53, 1.05], actual: [5, 0], points: 10, prediction: "2-0" }, // LOCK: Smart Top 4 Home
    { home: "Nott'm Forest", away: "Arsenal", xg: [0.67, 1.68], actual: [0, 1], points: 20, prediction: "0-1" }, // LOCK: Standard Away
    { home: "Spurs", away: "Coventry", xg: [1.59, 0.94], actual: [3, 1], points: 10, prediction: "2-1" }, // LOCK: Chaos Rule
  ];

  // MW9 — 80 points.
  const MW9: Case[] = [
    { home: "Chelsea", away: "Man Utd", xg: [1.58, 1.18], actual: [2, 0], points: 10, prediction: "2-1" }, // LOCK: Chaos Rule
    { home: "Man City", away: "Brighton", xg: [2.65, 1.15], actual: [0, 1], points: 0, prediction: "2-0" }, // LOCK: Smart Top 4 Home
    { home: "Bournemouth", away: "Leeds", xg: [1.5, 1.0], actual: [2, 0], points: 0, prediction: "0-1" }, // LOCK: Standard Away
    { home: "Coventry", away: "Sunderland", xg: [1.03, 1.36], actual: [3, 1], points: 10, prediction: "1-0" }, // LOCK: Standard Home
    { home: "Hull", away: "Ipswich", xg: [1.66, 0.91], actual: [2, 2], points: 0, prediction: "1-0" }, // LOCK: Standard Home
    { home: "Brentford", away: "Nott'm Forest", xg: [2.02, 1.29], actual: [2, 0], points: 10, prediction: "2-1" }, // LOCK: Standard Home
    { home: "Spurs", away: "Crystal Palace", xg: [1.59, 1.33], actual: [2, 0], points: 10, prediction: "2-1" }, // LOCK: Chaos Rule
    { home: "Aston Villa", away: "Fulham", xg: [1.73, 1.09], actual: [1, 1], points: 20, prediction: "1-1" }, // SNIPE: Mid-Table Deadlock
    { home: "Liverpool", away: "Arsenal", xg: [1.13, 1.31], actual: [0, 1], points: 20, prediction: "0-1" }, // LOCK: Smart Top 4 Home
    { home: "Newcastle", away: "Everton", xg: [1.79, 0.83], actual: [0, 1], points: 0, prediction: "1-1" }, // SNIPE: Mid-Table Deadlock
  ];

  // MW10 — 90 points.
  const MW10: Case[] = [
    { home: "Everton", away: "Coventry", xg: [1.25, 0.79], actual: [3, 1], points: 10, prediction: "2-1" }, // LOCK: Mid vs Bottom
    { home: "Leeds", away: "Spurs", xg: [1.47, 1.76], actual: [1, 0], points: 0, prediction: "1-2" }, // LOCK: Chaos Rule
    { home: "Arsenal", away: "Hull", xg: null, actual: [1, 0], points: 10, prediction: "2-0" }, // LOCK: Smart Top 4 Home
    { home: "Fulham", away: "Newcastle", xg: [1.43, 1.56], actual: [1, 1], points: 20, prediction: "1-1" }, // SNIPE: Mid-Table Deadlock
    { home: "Nott'm Forest", away: "Man City", xg: null, actual: [3, 1], points: 0, prediction: "0-1" }, // SNIPE: Elite Away
    { home: "Crystal Palace", away: "Liverpool", xg: [1.18, 1.87], actual: [1, 3], points: 10, prediction: "0-1" }, // LOCK: Standard Away
    { home: "Sunderland", away: "Chelsea", xg: [1.076, 1.221], actual: [1, 0], points: 0, prediction: "1-1" }, // LOCK: Chaos Rule
    { home: "Ipswich", away: "Bournemouth", xg: [1.03, 2.29], actual: [1, 2], points: 20, prediction: "1-2" }, // LOCK: Standard Away
    { home: "Brighton", away: "Brentford", xg: [1.6, 1.18], actual: [2, 0], points: 20, prediction: "2-0" }, // LOCK: Smart Top 4 Home
    { home: "Man Utd", away: "Aston Villa", xg: [1.58, 1.14], actual: [4, 4], points: 0, prediction: "2-1" }, // LOCK: Chaos Rule
  ];

  it.each([
    ["MW1", MW1],
    ["MW4", MW4],
    ["MW5", MW5],
    ["MW7", MW7],
    ["MW9", MW9],
    ["MW10", MW10],
  ] as Array<[string, Case[]]>)("%s — every fixture picks and scores as the backtest records", (_week, cases) => {
    const results = replay(cases);
    expect(results.map((r) => r.prediction)).toEqual(cases.map((c) => c.prediction));
    expect(results.map((r) => r.points)).toEqual(cases.map((c) => c.points));
  });

  it("holds the guardrail weeks: MW5 >= 100, MW7 >= 100, MW9 >= 80, MW10 >= 90", () => {
    const total = (cases: Case[]) => replay(cases).reduce((sum, r) => sum + r.points, 0);
    expect(total(MW5)).toBeGreaterThanOrEqual(100);
    expect(total(MW7)).toBeGreaterThanOrEqual(100);
    expect(total(MW9)).toBeGreaterThanOrEqual(80);
    expect(total(MW10)).toBeGreaterThanOrEqual(90);
  });

  it("draw-rule fix — a Chaos side away no longer forces a 1-1: +10 each on MW1, MW5 and MW7", () => {
    const total = (cases: Case[]) => replay(cases).reduce((sum, r) => sum + r.points, 0);
    expect(total(MW1)).toBe(70);
    // Totals after Hull moved to Standard (MW5 -10, MW7 +10).
    expect(total(MW5)).toBe(100);
    expect(total(MW7)).toBe(120);

    const pick = (cases: Case[], match: string) =>
      replay(cases).find((r) => `${r.case.home} vs ${r.case.away}` === match)!;
    // The three fixtures the fix scores on: the higher-xG side, home or away.
    expect(pick(MW1, "Hull vs Man Utd")).toMatchObject({ prediction: "2-1", points: 10 });
    expect(pick(MW5, "Brentford vs Chelsea")).toMatchObject({ prediction: "2-1", points: 10 });
    expect(pick(MW7, "Everton vs Chelsea")).toMatchObject({ prediction: "1-2", points: 10 });
    // The exact 1-1s inside the band survive.
    expect(pick(MW5, "Fulham vs Man Utd")).toMatchObject({ prediction: "1-1", points: 20 });
    expect(pick(MW7, "Leeds vs Man Utd")).toMatchObject({ prediction: "1-1", points: 20 });
    // Not every flip lands: Spurs were rated 0.29 better at Leeds and lost.
    expect(pick(MW10, "Leeds vs Spurs")).toMatchObject({ prediction: "1-2", points: 0 });
    // The Deadlock Snipe keeps its own, wider gate: a 0.65 gap is still a 1-1.
    expect(pick(MW9, "Aston Villa vs Fulham")).toMatchObject({ prediction: "1-1", points: 20 });
    // The tier pick survives a home xG edge: MW1's exact 0-1 at a 0.56 gap.
    expect(pick(MW1, "Nott'm Forest vs Leeds")).toMatchObject({ prediction: "0-1", points: 20 });
  });

  it("lifts MW4 from 40 to 50 — only the Standard Away draw is fixable by xG", () => {
    const results = replay(MW4);
    expect(results.reduce((sum, r) => sum + r.points, 0)).toBe(50);

    const byMatch = new Map(results.map((r) => [`${r.case.home} vs ${r.case.away}`, r]));
    // The Bournemouth trap: a 0.01 xG gap is a draw, not a 0-1.
    expect(byMatch.get("Bournemouth vs Brentford")!.prediction).toBe("1-1");
    expect(byMatch.get("Bournemouth vs Brentford")!.points).toBe(10);
    // The Spurs trap is not fixable by xG: the Engine rates Spurs 0.35 better,
    // and MW9 Spurs 2-0 Crystal Palace (0.25) pins the gate below that.
    expect(byMatch.get("Spurs vs Everton")!.prediction).toBe("2-1");
    expect(byMatch.get("Spurs vs Everton")!.points).toBe(0);
    // The Leeds trap is not fixable by xG either: the Engine's favourite was
    // Newcastle (1.73 vs 1.26), and the 0.47 gap is far inside the deadlock band.
    expect(byMatch.get("Leeds vs Newcastle")!.prediction).toBe("1-1");
    expect(byMatch.get("Leeds vs Newcastle")!.points).toBe(0);
    // The existing Chaos-home guard still holds its 10.
    expect(byMatch.get("Chelsea vs Hull")!.prediction).toBe("1-1");
    expect(byMatch.get("Chelsea vs Hull")!.points).toBe(10);
  });

  it("lifts MW9 from 40 to 80 on the three fixtures the fix targets", () => {
    const results = replay(MW9);
    expect(results.reduce((sum, r) => sum + r.points, 0)).toBe(80);

    const byMatch = new Map(results.map((r) => [`${r.case.home} vs ${r.case.away}`, r]));
    // Chaos at home, and the better of two Chaos sides, now take the win line.
    expect(byMatch.get("Chelsea vs Man Utd")!.prediction).toBe("2-1");
    expect(byMatch.get("Chelsea vs Man Utd")!.points).toBe(10);
    expect(byMatch.get("Spurs vs Crystal Palace")!.prediction).toBe("2-1");
    expect(byMatch.get("Spurs vs Crystal Palace")!.points).toBe(10);
    // The Top 4 Derby coin flip lands the exact scoreline.
    expect(byMatch.get("Liverpool vs Arsenal")!.prediction).toBe("0-1");
    expect(byMatch.get("Liverpool vs Arsenal")!.points).toBe(20);
    // Not fixable by xG: the Engine rates City 2.65 vs Brighton 1.15, so the
    // home branch keeps 2-0 and the 0-1 away win still misses.
    expect(byMatch.get("Man City vs Brighton")!.prediction).toBe("2-0");
    expect(byMatch.get("Man City vs Brighton")!.points).toBe(0);
  });
});

describe("Hull plays as a Standard side", () => {
  const pickFor = (home: string, away: string, xg: XgPair) =>
    generateV2Predictions([{ home, away }], () => xg)[0];

  it("is in none of the four tier lists", () => {
    for (const list of [TOP_4, MID_TABLE, BOTTOM_5, CHAOS_TEAMS]) expect(list).not.toContain("Hull");
  });

  it("is the stronger side away to a Bottom 5 club (MW2 Coventry 0-1 Hull, exact)", () => {
    expect(pickFor("Coventry", "Hull", [0.99, 1.97])).toMatchObject({
      Category: "LOCK: Standard Away",
      Prediction: "0-1",
    });
  });

  it("loses 1-0 away to a Mid-Table club, not 2-1 (MW7 Fulham 1-0 Hull exact, MW5 Newcastle 2-1 Hull outcome)", () => {
    expect(pickFor("Fulham", "Hull", [1.23, 1.44])).toMatchObject({
      Category: "LOCK: Standard Home",
      Prediction: "1-0",
    });
    expect(pickFor("Newcastle", "Hull", [1.37, 1.24])).toMatchObject({
      Category: "LOCK: Standard Home",
      Prediction: "1-0",
    });
  });

  it("is no longer a Home Fortress Snipe target for a Top 4 host", () => {
    expect(generateV2Predictions([{ home: "Arsenal", away: "Hull" }])[0]).toMatchObject({
      Category: "LOCK: Smart Top 4 Home",
      Prediction: "2-0",
      Target_Pts: 10,
    });
  });
});

describe("V4 refactor — decay, slump, dynamic tiers, and the Snipe xG override", () => {
  /** Complete TeamForm with sensible defaults; override only what a test needs. */
  const formOf = (over: Partial<TeamForm> = {}): TeamForm => ({
    n: 5,
    points: 15,
    ppg: 2.4,
    recent: ["W", "W", "W", "W", "W"],
    winless: 0,
    xgFor: 2,
    xgAgainst: 1,
    xgSamples: 5,
    xgForHome: 2,
    xgAgainstHome: 1,
    xgForAway: 2,
    xgAgainstAway: 1,
    homeXgSamples: 3,
    awayXgSamples: 2,
    lastDate: "2026-08-01T00:00:00Z",
    ...over,
  });
  const fixtures = [
    { home: "Arsenal", away: "Fulham" },
    { home: "Brighton", away: "Leeds" },
  ];
  const form = (over: Partial<TeamForm>) => () => formOf(over);

  it("LEGACY_V4_CONFIG reproduces the untouched V2 output", () => {
    const legacy = generateV2Predictions(fixtures, null);
    expect(generateV2Predictions(fixtures, null, LEGACY_V4_CONFIG, null)).toEqual(legacy);
  });

  it("a winless streak demotes a Top 4 side to Mid-Table for that matchweek", () => {
    const cfg = { ...LEGACY_V4_CONFIG, slumpWinless: 3, slumpDrop: 1 };
    const healthy = generateV2Predictions(fixtures, null, LEGACY_V4_CONFIG, null);
    // Arsenal is Top 4 at home vs a Mid-Table side: normally a Smart Top 4 Home.
    expect(healthy[0].Category).toBe("LOCK: Smart Top 4 Home");
    const slumping = generateV2Predictions(fixtures, null, cfg, form({ winless: 4, ppg: 0.6 }));
    expect(slumping[0].Category).not.toBe("LOCK: Smart Top 4 Home");
  });

  it("the slump rule stays off when the side has too few matches to judge", () => {
    const cfg = { ...LEGACY_V4_CONFIG, slumpWinless: 3, slumpDrop: 1, minFormMatches: 3 };
    const thin = generateV2Predictions(fixtures, null, cfg, form({ n: 2, winless: 2 }));
    expect(thin[0].Category).toBe("LOCK: Smart Top 4 Home");
  });

  it("a strong contradictory real-xG gap cancels a Mid-Table Deadlock Snipe", () => {
    const cfg = { ...LEGACY_V4_CONFIG, snipeXgOverride: 0.5 };
    const f = [
      { home: "Leeds", away: "Brentford" },
      { home: "Arsenal", away: "Fulham" },
    ];
    // Leeds at home, Brentford away, both Mid-Table: the Deadlock pattern wants a draw.
    expect(generateV2Predictions(f, null, LEGACY_V4_CONFIG, null)[0].Category).toBe(
      "SNIPE: Mid-Table Deadlock",
    );

    // Build a resolver that keeps both sides inside the engine's own
    // MID_DEADLOCK_MAX_XG_GAP window (so the Snipe still *looks* valid) while
    // the rolling real-xG differential contradicts backing a home draw.
    const withDiff = (homeDiff: number, awayDiff: number) => (_i: number, team: string) => {
      const d = team === "Leeds" ? homeDiff : awayDiff;
      return formOf({
        n: 5, points: 6, ppg: 1.4, recent: ["D", "W", "D", "L", "D"],
        xgFor: 1.5 + d / 2, xgAgainst: 1.5 - d / 2,
        xgForHome: 1.5 + d / 2, xgAgainstHome: 1.5 - d / 2,
        xgForAway: 1.5 + d / 2, xgAgainstAway: 1.5 - d / 2,
      });
    };

    // Leeds -1.00 vs Brentford +1.00: a 2.00 rolling differential, far past 0.5.
    const contradicted = generateV2Predictions(f, null, cfg, withDiff(-1.0, 1.0));
    expect(contradicted[0].Category).not.toContain("Snipe");
    expect(contradicted[0].Category).toBe("LOCK: Standard Home");

    // The same shape but only 0.4 apart on each side (0.8 total) still fires;
    // 0.2 apart each (0.4 total) is below the 0.5 threshold and must not.
    expect(generateV2Predictions(f, null, cfg, withDiff(-0.4, 0.4))[0].Category).not.toContain("Snipe");
    expect(generateV2Predictions(f, null, cfg, withDiff(-0.2, 0.2))[0].Category).toBe(
      "SNIPE: Mid-Table Deadlock",
    );
  });

  it("refuses to let a single xG match veto a pick", () => {
    const cfg = { ...LEGACY_V4_CONFIG, snipeXgOverride: 0.5, minXgSamples: 3 };
    const f = [
      { home: "Leeds", away: "Brentford" },
      { home: "Arsenal", away: "Fulham" },
    ];
    // Stub the *engine* xG to an exact deadlock, so the engine's own
    // MID_DEADLOCK_MAX_XG_GAP gate cannot be what refuses the Snipe — that
    // isolates the rolling-xG override as the only thing under test.
    const engine = () => [1.30, 1.30] as XgPair;
    const mk = (xgSamples: number) => (_i: number, team: string) =>
      team === "Leeds"
        ? formOf({ n: 5, points: 6, ppg: 1.4, recent: ["D","W","D","L","D"], xgFor: 1.0, xgAgainst: 2.0, xgSamples })
        : formOf({ n: 5, points: 6, ppg: 1.4, recent: ["D","W","D","L","D"], xgFor: 2.0, xgAgainst: 1.0, xgSamples });

    // A 2.00 rolling differential would cancel the Snipe if we trusted it.
    expect(generateV2Predictions(f, engine, cfg, mk(5))[0].Category).toBe("LOCK: Standard Home");
    // One match of real xG is not evidence enough to veto a rule-tree pick.
    expect(generateV2Predictions(f, engine, cfg, mk(1))[0].Category).toBe("SNIPE: Mid-Table Deadlock");
  });

  it("demotes a strongly-favoured Standard host from a home win to a draw", () => {
    // Two Standard-tier sides, so the tree takes the Standard branch.
    const f = [{ home: "Bournemouth", away: "Hull" }];
    const engine = () => [2.2, 1.0] as XgPair; // a 1.20 home edge
    const off = generateV2Predictions(f, engine, { ...LEGACY_V4_CONFIG }, null);
    const on = generateV2Predictions(
      f,
      engine,
      { ...LEGACY_V4_CONFIG, standardHomeOverconfidenceGap: 0.7, standardHomeOverconfidenceLine: "1-1" },
      null,
    );
    const outcome = (p: string) => {
      const [h, a] = p.split("-").map(Number);
      return h > a ? "H" : h < a ? "A" : "D";
    };
    // Without the gate the tree locks a home win; with it, a draw.
    expect(outcome(off[0].Prediction)).toBe("H");
    expect(outcome(on[0].Prediction)).toBe("D");
    // The branch keeps its name — only the locked outcome changes.
    expect(on[0].Category).toBe(off[0].Category);
  });

  it("leaves a Standard host alone when the Engine does not over-rate it", () => {
    const f = [{ home: "Bournemouth", away: "Hull" }];
    const engine = () => [1.4, 1.2] as XgPair; // a 0.20 edge, under the gate
    const on = generateV2Predictions(
      f,
      engine,
      { ...LEGACY_V4_CONFIG, standardHomeOverconfidenceGap: 0.7 },
      null,
    );
    const [h, a] = on[0].Prediction.split("-").map(Number);
    expect(h).toBeGreaterThan(a);
  });

  it("keeps the Standard Home gate off in LEGACY and on in LIVE", () => {
    expect(LEGACY_V4_CONFIG.standardHomeOverconfidenceGap).toBeNull();
    expect(V4_LIVE_CONFIG.standardHomeOverconfidenceGap).toBeGreaterThan(0);
  });

  it("ships a live config that actually enables the fixes", () => {
    expect(V4_LIVE_CONFIG.slumpWinless).toBeGreaterThan(0);
    expect(V4_LIVE_CONFIG.snipeXgOverride).not.toBeNull();
    expect(V4_LIVE_CONFIG).not.toEqual(LEGACY_V4_CONFIG);
  });
});

describe("buildFormTable — venue splits", () => {
  it("separates home xG from away xG instead of blending them", () => {
    const history = [
      // Home team scores 2.0 xG at home, then 0.2 xG away.
      { id: "a", homeTeam: "Arsenal", awayTeam: "Hull", leagueSlug: "eng.1",
        matchDate: "2026-08-01T00:00:00Z", homeGoals: 2, awayGoals: 0,
        competitionName: null, source: "github-datasets", homeXg: 2.0, awayXg: 0.4 },
      { id: "b", homeTeam: "Hull", awayTeam: "Arsenal", leagueSlug: "eng.1",
        matchDate: "2026-08-08T00:00:00Z", homeGoals: 1, awayGoals: 1,
        competitionName: null, source: "github-datasets", homeXg: 1.1, awayXg: 0.2 },
    ] as never;
    const table = buildFormTable({ history, window: 5 });
    const arsenal = table.get("Arsenal")!;
    // Blended average would be (2.0 + 0.2) / 2 = 1.1 and hide both halves.
    expect(arsenal.xgForHome).toBeCloseTo(2.0, 5);
    expect(arsenal.xgForAway).toBeCloseTo(0.2, 5);
    expect(arsenal.homeXgSamples).toBe(1);
    expect(arsenal.awayXgSamples).toBe(1);
    expect(arsenal.xgSamples).toBe(2);
  });

  it("returns null venue splits when the window has no match at that venue", () => {
    const history = [
      { id: "a", homeTeam: "Arsenal", awayTeam: "Hull", leagueSlug: "eng.1",
        matchDate: "2026-08-01T00:00:00Z", homeGoals: 2, awayGoals: 0,
        competitionName: null, source: "github-datasets", homeXg: 2.0, awayXg: 0.4 },
    ] as never;
    const table = buildFormTable({ history, window: 5 });
    const hull = table.get("Hull")!;
    expect(hull.xgForHome).toBeNull();
    expect(hull.xgForAway).toBeCloseTo(0.4, 5);
  });
});


const ENABLED = { ...MARKET_BLEND_CONFIG, enabled: true };

describe("Market odds layer", () => {
  const odds = (home: number, draw: number, away: number) => ({ home, draw, away });

  it("removes the bookmaker overround so probabilities sum to 1", () => {
    // 1.20 / 7.00 / 13.00 carries about 5.5% vig on the two short prices.
    const p = impliedProbabilities(odds(1.2, 7, 13))!;
    expect(p[0] + p[1] + p[2]).toBeCloseTo(1, 10);
    expect(p[0]).toBeGreaterThan(p[1]);
    expect(p[1]).toBeGreaterThan(p[2]);
  });

  it("converts American moneylines in both directions", () => {
    expect(americanToDecimal(150)).toBeCloseTo(2.5, 10);   // +150 underdog
    expect(americanToDecimal(-200)).toBeCloseTo(1.5, 10);  // -200 favourite
    expect(americanToDecimal(100)).toBeCloseTo(2.0, 10);   // even money
    expect(americanToDecimal(null)).toBeNull();
    expect(americanToDecimal(0)).toBeNull();
    expect(americanToDecimal(-100)).toBeCloseTo(2.0, 10);
  });

  it("leaves the engine pick alone when the market agrees on the winner", () => {
    const preds = [{ Match: "A vs B", Category: "LOCK: Standard Home", Prediction: "2-0", Target_Pts: 10 }];
    // Home is a heavy favourite, so the market agrees with a home-win lock.
    expect(applyMarketBlend(preds, [odds(1.3, 5, 9)])[0].Prediction).toBe("2-0");
  });

  it("takes the market's side when it disagrees about the winner", () => {
    const preds = [{ Match: "A vs B", Category: "LOCK: Standard Home", Prediction: "1-0", Target_Pts: 10 }];
    // Away is the heavy favourite: the engine says home, the market says away.
    expect(applyMarketBlend(preds, [odds(6, 4, 1.4)], ENABLED)[0].Prediction).toBe("1-2");
  });

  it("keeps the engine's category so the pick's reasoning stays traceable", () => {
    const preds = [{ Match: "A vs B", Category: "LOCK: Chaos Rule", Prediction: "2-1", Target_Pts: 10 }];
    expect(applyMarketBlend(preds, [odds(7, 4, 1.35)], ENABLED)[0].Category).toBe("LOCK: Chaos Rule");
  });

  it("is inert without a usable price", () => {
    const preds = [{ Match: "A vs B", Category: "LOCK: Standard Home", Prediction: "1-0", Target_Pts: 10 }];
    expect(applyMarketBlend(preds, [null])[0].Prediction).toBe("1-0");
    expect(applyMarketBlend(preds, [odds(0, 4, 1.4)])[0].Prediction).toBe("1-0");
    expect(applyMarketBlend(preds, [odds(1.0, 1.0, 1.0)])[0].Prediction).toBe("1-0");
  });

  it("respects minConfidence", () => {
    const preds = [{ Match: "A vs B", Category: "LOCK: Standard Home", Prediction: "1-0", Target_Pts: 10 }];
    const close = odds(3.2, 3.3, 2.2); // market only mildly favours away
    expect(applyMarketBlend(preds, [close], { ...ENABLED, minConfidence: 0 })[0].Prediction).toBe("1-2");
    expect(applyMarketBlend(preds, [close], { ...ENABLED, minConfidence: 0.6 })[0].Prediction).toBe("1-0");
  });

  it("is disabled wholesale when enabled is false", () => {
    const preds = [{ Match: "A vs B", Category: "LOCK: Standard Home", Prediction: "1-0", Target_Pts: 10 }];
    expect(applyMarketBlend(preds, [odds(6, 4, 1.4)], { ...MARKET_BLEND_CONFIG, enabled: false })[0].Prediction).toBe("1-0");
  });
});
