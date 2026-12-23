import { describe, expect, it } from "vitest";
import {
  deriveEventFeed,
  feedMatchesScore,
  foldMinute,
  isGoalEvent,
  marketNeedsEventFeed,
  parseBaseMinute,
  type EspnTimelineEvent,
} from "./eventFeed";
import { evaluateLeg, type MatchResult } from "./evaluate";

function ev(text: string, clock: string | undefined, team?: { id?: string; homeAway?: string }): EspnTimelineEvent {
  return { type: { text }, clock: clock === undefined ? null : { displayValue: clock }, team };
}

describe("parseBaseMinute / foldMinute", () => {
  it("keeps stoppage in its own half for the base minute", () => {
    expect(parseBaseMinute({ displayValue: "10'" })).toBe(10);
    expect(parseBaseMinute({ displayValue: "45+2'" })).toBe(45);
    expect(parseBaseMinute({ displayValue: "90+4'" })).toBe(90);
  });

  it("folds stoppage into the running clock for the goal sequence", () => {
    expect(foldMinute({ displayValue: "10'" })).toBe(10);
    expect(foldMinute({ displayValue: "45+2'" })).toBe(47);
    expect(foldMinute({ displayValue: "90+4'" })).toBe(94);
  });

  it("falls back to the seconds value and to null", () => {
    expect(parseBaseMinute({ value: 600 })).toBe(10);
    expect(foldMinute({ value: 600 })).toBe(10);
    expect(parseBaseMinute(null)).toBeNull();
    expect(foldMinute(undefined)).toBeNull();
  });
});

describe("isGoalEvent", () => {
  it("counts real score changes and scored penalties, not goal kicks", () => {
    expect(isGoalEvent("Goal")).toBe(true);
    expect(isGoalEvent("Own Goal")).toBe(true);
    expect(isGoalEvent("Penalty - Scored")).toBe(true);
    expect(isGoalEvent("Goal Kick")).toBe(false);
    expect(isGoalEvent("Yellow Card")).toBe(false);
  });
});

describe("deriveEventFeed", () => {
  it("builds the goal sequence and halftime split from attributed events", () => {
    const teamSideById = new Map([["10", "home" as const], ["11", "away" as const]]);
    const feed = deriveEventFeed(
      [
        ev("Goal", "10'", { homeAway: "home" }),          // inline side wins
        ev("Goal", "30'", { id: "11" }),                   // header team map
        ev("Yellow Card", "35'", { id: "10" }),            // ignored
        ev("Goal", "40'", { id: "10" }),
        ev("Goal", "55'", { id: "10" }),
      ],
      teamSideById,
    );
    expect(feed).not.toBeNull();
    expect(feed!.goals).toEqual([
      { team: "home", minute: 10 },
      { team: "away", minute: 30 },
      { team: "home", minute: 40 },
      { team: "home", minute: 55 },
    ]);
    // 45+2' stoppage goals belong to the FIRST half for the split…
    expect(feed!.halftime).toEqual({ home: 2, away: 1 });
  });

  it("counts a 45+2 goal as first-half for the split but minute 47 in the sequence", () => {
    const feed = deriveEventFeed(
      [ev("Goal", "45+2'", { homeAway: "home" }), ev("Goal", "50'", { homeAway: "away" })],
      new Map(),
    );
    expect(feed!.halftime).toEqual({ home: 1, away: 0 });
    expect(feed!.goals).toEqual([
      { team: "home", minute: 47 },
      { team: "away", minute: 50 },
    ]);
  });

  it("returns null when a goal's team cannot be attributed", () => {
    expect(deriveEventFeed([ev("Goal", "10'", { id: "999" })], new Map())).toBeNull();
    expect(deriveEventFeed([ev("Goal", "10'")], new Map())).toBeNull();
  });

  it("returns null when a goal has no parseable minute", () => {
    expect(deriveEventFeed([ev("Goal", undefined, { homeAway: "home" })], new Map())).toBeNull();
  });

  it("returns an empty feed for a goalless timeline", () => {
    const feed = deriveEventFeed([ev("Yellow Card", "10'", { homeAway: "home" })], new Map());
    expect(feed).toEqual({ goals: [], halftime: { home: 0, away: 0 } });
  });
});

describe("feedMatchesScore", () => {
  const feed = deriveEventFeed([ev("Goal", "10'", { homeAway: "home" })], new Map())!;
  it("accepts only a count that equals the final score", () => {
    expect(feedMatchesScore(feed, 1, 0)).toBe(true);
    expect(feedMatchesScore(feed, 2, 0)).toBe(false);
    expect(feedMatchesScore(null, 0, 0)).toBe(false);
  });
});

describe("marketNeedsEventFeed", () => {
  it("gates exactly the markets whose registry inputs need the feed", () => {
    expect(marketNeedsEventFeed("Arsenal Consecutive Goals (3 in a row)")).toBe(true);
    expect(marketNeedsEventFeed("2+ Consecutive Goals (Same Team)")).toBe(true);
    expect(marketNeedsEventFeed("Goal in Both Halves")).toBe(true);
    expect(marketNeedsEventFeed("1st Half Goals O/U 1.5")).toBe(true);
    expect(marketNeedsEventFeed("2nd Half Goals O/U 0.5")).toBe(true);
    expect(marketNeedsEventFeed("Total Corners O/U 9.5")).toBe(false);
    expect(marketNeedsEventFeed("Match Result: Arsenal Win")).toBe(false);
    expect(marketNeedsEventFeed(null)).toBe(false);
  });
});

describe("1H/2H O/U lines settle from the event-feed halftime", () => {
  const result: MatchResult = {
    eventId: "espn:1",
    leagueSlug: "eng.1",
    date: new Date().toISOString().slice(0, 10),
    homeName: "Arsenal",
    awayName: "Chelsea",
    homeScore: 3,
    awayScore: 1,
    halftime: { home: 2, away: 1 },
  };

  it("settles the first-half line from the derived split (no stats object)", () => {
    // First half total = 2 + 1 = 3 > 1.5
    expect(evaluateLeg({ marketName: "1st Half Goals O/U 1.5", selection: "Over 1.5" }, result)).toBe("won");
    expect(evaluateLeg({ marketName: "1st Half Goals O/U 3.5", selection: "Over 3.5" }, result)).toBe("lost");
  });

  it("settles the second-half line as full-time minus halftime", () => {
    // Second half = 4 − 3 = 1 < 1.5
    expect(evaluateLeg({ marketName: "2nd Half Goals O/U 1.5", selection: "Over 1.5" }, result)).toBe("lost");
    expect(evaluateLeg({ marketName: "2nd Half Goals O/U 0.5", selection: "Over 0.5" }, result)).toBe("won");
  });

  it("stays pending when neither stats nor halftime exist", () => {
    const bare = { ...result, halftime: undefined };
    expect(
      evaluateLeg({ marketName: "1st Half Goals O/U 1.5", selection: "Over 1.5" }, bare),
    ).toBe("pending");
  });
});
