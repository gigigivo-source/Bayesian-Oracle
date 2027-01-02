import { describe, expect, it } from "vitest";
import type { V6LiveMarket } from "@/lib/v6-predictor-server";
import type { RealBookOdds } from "@/lib/va/realOddsFetcher";
import {
  evaluateQuoteCheck,
  exactScoreSelection,
  fixtureCutoffAt,
  isFixtureLocked,
  normalizedMarketProbabilities,
  relativeProbabilityDrift,
  slateTiming,
  snapshotDecision,
  validateSnapshotDraft,
  V8_SNAPSHOT_LOCK_LEAD_MS,
  V8_SNAPSHOT_REFRESH_MS,
} from "./policy";
import type { V8SnapshotDraft, V8SnapshotRow } from "./types";

const KICKOFF = "2027-10-24T16:00:00.000Z";
const GENERATED = new Date("2027-10-24T13:30:00.000Z");
const TIMING = {
  earliestKickoffAt: KICKOFF,
  cutoffAt: "2027-10-24T15:00:00.000Z",
};

function market(home = 2, draw = 3.5, away = 4, observedAt = "2027-10-24T13:00:00.000Z"): V6LiveMarket {
  const probabilities = normalizedMarketProbabilities(home, draw, away);
  if (!probabilities) throw new Error("test market is invalid");
  const overround = 1 / home + 1 / draw + 1 / away;
  return {
    home,
    draw,
    away,
    bookmaker: "Bet365",
    observedAt,
    timestampBasis: "client-observed-response",
    probabilities,
    overround,
  };
}

function causalTimes(marketObservedAt: string): string[] {
  return [
    marketObservedAt,
    ...Array.from({ length: 10 }, (_, index) => `2027-10-24T12:${String(50 + index).padStart(2, "0")}:00.000Z`),
  ];
}

function row(): V8SnapshotRow {
  return {
    fixtureId: "fixture-1",
    kickoffAt: KICKOFF,
    leagueSlug: "eng.1",
    home: { name: "Arsenal", logo: null },
    away: { name: "Chelsea", logo: null },
    state: "pre",
    actual: null,
    form: { home: null, away: null },
    prediction: "2-1",
    category: "V8: NO-CHEAT ENSEMBLE",
    targetPts: 20,
    status: "ready",
    insufficientReason: null,
    v8: null,
    market: market(),
    marketDiagnostics: {
      fixtureId: "fixture-1",
      selectedBookmaker: "Bet365",
      skippedBookmakers: [],
      issues: [],
    },
  };
}

function draft(): V8SnapshotDraft {
  const value = row();
  return {
    rows: [value],
    causalObservedAt: { "fixture-1": causalTimes(value.market!.observedAt) },
    settlement: {
      fixtures: [{ home: "Arsenal", away: "Chelsea", kickoffAt: KICKOFF, state: "pre" }],
      predictions: [{ Match: "Arsenal vs Chelsea", Category: value.category, Prediction: "2-1", Target_Pts: 20 }],
      actuals: [null],
    },
  };
}

function liveQuote(bookmaker = "Bet365", home = 2): RealBookOdds[] {
  return (["Home", "Draw", "Away"] as const).map((selection, index) => ({
    fixtureHome: "Arsenal",
    fixtureAway: "Chelsea",
    fixtureKickoff: KICKOFF,
    bookmaker,
    marketLabel: "h2h",
    line: null,
    selection,
    odds: [home, 3.5, 4][index]!,
  }));
}

describe("Option B causal cutoff and refresh", () => {
  it("uses the earliest kickoff and freezes exactly 60 minutes before it", () => {
    expect(V8_SNAPSHOT_LOCK_LEAD_MS).toBe(60 * 60_000);
    expect(slateTiming([
      { date: "2027-10-24T18:00:00.000Z" },
      { date: KICKOFF },
    ])).toEqual(TIMING);
  });

  it("fails closed for an invalid kickoff or an empty slate", () => {
    expect(slateTiming([])).toBeNull();
    expect(slateTiming([{ date: "not-a-date" }])).toBeNull();
  });

  it("serves for less than one hour and refreshes at the one-hour boundary", () => {
    const payload = { generatedAt: GENERATED.toISOString(), ...TIMING };
    expect(snapshotDecision(payload, GENERATED.getTime(), Date.parse(TIMING.cutoffAt))).toBe("serve");
    expect(snapshotDecision(payload, GENERATED.getTime() + V8_SNAPSHOT_REFRESH_MS - 1, Date.parse(TIMING.cutoffAt))).toBe("serve");
    expect(snapshotDecision(payload, GENERATED.getTime() + V8_SNAPSHOT_REFRESH_MS, Date.parse(TIMING.cutoffAt))).toBe("refresh");
  });

  it("never generates across the absolute freeze", () => {
    const payload = { generatedAt: GENERATED.toISOString(), ...TIMING };
    expect(snapshotDecision(payload, Date.parse(TIMING.cutoffAt), Date.parse(TIMING.cutoffAt))).toBe("serve");
    expect(validateSnapshotDraft(draft(), TIMING, new Date(TIMING.cutoffAt))).toBe("snapshot_generation_crossed_lock");
  });
});

describe("snapshot validation", () => {
  it("rejects a ready row without a complete causal same-book market", () => {
    const value = draft();
    value.rows[0]!.market = null;
    expect(validateSnapshotDraft(value, TIMING, GENERATED)).toBe("ready_row_without_causal_market");
  });

  it("rejects probabilities that are not derived from the frozen same-book odds", () => {
    const value = draft();
    value.rows[0]!.market = {
      ...value.rows[0]!.market!,
      probabilities: [0.33, 0.33, 0.34],
    };
    expect(validateSnapshotDraft(value, TIMING, GENERATED)).toBe("ready_row_without_causal_market");
  });

  it("rejects market observations at or after the lock", () => {
    const value = draft();
    value.rows[0]!.market = market(2, 3.5, 4, TIMING.cutoffAt);
    expect(validateSnapshotDraft(value, TIMING, GENERATED)).toBe("non_causal_market_retained");
  });

  it("rejects a ready row with no causal observation audit", () => {
    const value = draft();
    value.causalObservedAt = {};
    expect(validateSnapshotDraft(value, TIMING, GENERATED)).toBe("missing_causal_observations");
  });

  it("rejects a market-only audit instead of treating the quote as causal features", () => {
    const value = draft();
    value.causalObservedAt = { "fixture-1": [value.rows[0]!.market!.observedAt] };
    expect(validateSnapshotDraft(value, TIMING, GENERATED)).toBe("incomplete_causal_observations");
  });

  it("accepts only the legacy duplicate market receipt in stored snapshots", () => {
    const value = draft();
    const observedAt = value.rows[0]!.market!.observedAt;
    value.causalObservedAt["fixture-1"] = [...causalTimes(observedAt), observedAt];
    expect(validateSnapshotDraft(value, TIMING, GENERATED)).toBeNull();

    value.causalObservedAt["fixture-1"] = [
      ...causalTimes(observedAt),
      "2027-10-24T12:59:00.000Z",
    ];
    expect(validateSnapshotDraft(value, TIMING, GENERATED)).toBe("incomplete_causal_observations");
  });

  it("rejects malformed or duplicate fixture identities", () => {
    const value = draft();
    value.rows.push({ ...value.rows[0]! });
    expect(validateSnapshotDraft(value, TIMING, GENERATED)).toBe("invalid_fixture_identity");
  });
});


describe("rolling fixture locks", () => {
  it("derives an independent cutoff for each kickoff and fails closed on invalid time", () => {
    expect(fixtureCutoffAt(KICKOFF)).toBe("2027-10-24T15:00:00.000Z");
    expect(fixtureCutoffAt("2027-10-24T20:00:00.000Z")).toBe("2027-10-24T19:00:00.000Z");
    expect(isFixtureLocked(KICKOFF, Date.parse("2027-10-24T14:59:59.000Z"))).toBe(false);
    expect(isFixtureLocked(KICKOFF, Date.parse("2027-10-24T15:00:00.000Z"))).toBe(true);
    expect(isFixtureLocked("not-a-date", 0)).toBe(true);
  });

  it("rejects a quote after the fixture cutoff but before kickoff", () => {
    expect(evaluateQuoteCheck(
      row(),
      liveQuote(),
      GENERATED.toISOString(),
      "2027-10-24T15:00:00.000Z",
    )).toMatchObject({ status: "quote_unavailable", reason: "post_cutoff_quote" });
  });
});

describe("live quote drift", () => {
  it("normalizes decimal prices and de-vigs the three outcomes", () => {
    const probabilities = normalizedMarketProbabilities(2, 3.5, 4);
    expect(probabilities).not.toBeNull();
    expect(probabilities!.reduce((sum, value) => sum + value, 0)).toBeCloseTo(1);
    expect(normalizedMarketProbabilities(1, 3.5, 4)).toBeNull();
    expect(normalizedMarketProbabilities(2, 4, 100)).toBeNull();
  });

  it("uses relative drift against the snapshot probability and strict >5% threshold", () => {
    expect(relativeProbabilityDrift(0.5, 0.525)).toBeCloseTo(0.05);
    expect(relativeProbabilityDrift(0.5, 0.526)).toBeGreaterThan(0.05);
    expect(relativeProbabilityDrift(0, 1)).toBeNull();
  });

  it("returns current for the same book and market and stale for material drift", () => {
    expect(evaluateQuoteCheck(row(), liveQuote(), GENERATED.toISOString()).status).toBe("current");
    const changed = evaluateQuoteCheck(row(), liveQuote("Bet365", 1.5), GENERATED.toISOString());
    expect(changed.status).toBe("stale");
    expect(changed.drift).toBeGreaterThan(0.05);
  });

  it("fails closed for a different bookmaker, incomplete lines, or missing quotes", () => {
    expect(evaluateQuoteCheck(row(), liveQuote("Pinnacle"), GENERATED.toISOString()).status).toBe("quote_unavailable");
    expect(evaluateQuoteCheck(row(), [], GENERATED.toISOString()).status).toBe("quote_unavailable");
    expect(evaluateQuoteCheck(row(), liveQuote().slice(0, 2), GENERATED.toISOString()).status).toBe("quote_unavailable");
  });

  it("canonicalizes only the live bookmaker label and compares case-insensitively", () => {
    const frozen = row();
    const before = structuredClone(frozen);
    const result = evaluateQuoteCheck(frozen, liveQuote("bEt365"), GENERATED.toISOString());
    expect(result.status).toBe("current");
    expect(result.bookmaker).toBe("Bet365");
    expect(frozen).toEqual(before);
  });

  it("distinguishes a different book from a missing same-book H2H market", () => {
    expect(evaluateQuoteCheck(row(), liveQuote("Pinnacle"), GENERATED.toISOString()).reason)
      .toBe("different_bookmaker_quote_unavailable");
    const totalsOnly = liveQuote().map((quote) => ({ ...quote, marketLabel: "totals" }));
    expect(evaluateQuoteCheck(row(), totalsOnly, GENERATED.toISOString()).reason)
      .toBe("same_bookmaker_h2h_market_unavailable");
    expect(evaluateQuoteCheck(row(), [], GENERATED.toISOString()).reason)
      .toBe("same_bookmaker_h2h_quote_unavailable");
  });

  it("fails closed when the live observation is at or after the authoritative kickoff", () => {
    expect(evaluateQuoteCheck(row(), liveQuote(), KICKOFF).status).toBe("quote_unavailable");
    expect(evaluateQuoteCheck(row(), liveQuote(), "2027-10-24T16:00:00.001Z").status).toBe("quote_unavailable");
    expect(evaluateQuoteCheck(row(), liveQuote(), GENERATED.toISOString(), KICKOFF).reason)
      .toBe("post_kickoff_quote");
    expect(evaluateQuoteCheck(row(), liveQuote(), GENERATED.toISOString()).status).toBe("current");
  });

  it("maps exact scores to 1X2 only for the warning and rejects malformed scores", () => {
    expect(exactScoreSelection("2-1")).toBe("Home");
    expect(exactScoreSelection("1-1")).toBe("Draw");
    expect(exactScoreSelection("0-2")).toBe("Away");
    expect(exactScoreSelection("2--1")).toBeNull();
    expect(exactScoreSelection("-1-0")).toBeNull();
  });
});
