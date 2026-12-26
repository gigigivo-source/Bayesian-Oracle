import { describe, expect, it } from "vitest";
import {
  parseLiveOddsFile,
  parseLiveOddsSnapshot,
  scanLiveValueBets,
  type LiveOddsSnapshot,
} from "./liveValue";
import type { Market } from "./types";

const AS_OF = new Date("2026-12-26T10:00:00Z");
const EVALUATION = new Date("2026-12-26T10:01:00Z");
const FIXTURE = {
  fixtureId: "fixture-1",
  kickoff: "2026-12-26T15:00:00Z",
  home: "Arsenal",
  away: "Chelsea",
};

function market(overrides: Partial<Market> = {}): Market {
  return {
    id: "RES_1",
    name: "Match Result: Arsenal Win",
    family: "Goals",
    selection: "Arsenal Win",
    hitRate: 0.4,
    fairOdds: 2.5,
    ciLower: null,
    ciUpper: null,
    ciWidth: null,
    uncertaintyStatus: "not_empirically_calibrated",
    fairOddsBest: null,
    fairOddsWorst: null,
    mqs: null,
    grade: "UNRATED",
    confidence: "LOW",
    disagreementIndex: null,
    rejected: false,
    niche: false,
    ...overrides,
  };
}

function rawQuote(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    fixtureId: FIXTURE.fixtureId,
    marketId: "RES_1",
    selection: "Arsenal Win",
    bookmaker_odds: 3,
    ...overrides,
  };
}

function snapshot(quotes: Record<string, unknown>[] = [rawQuote()]): LiveOddsSnapshot {
  return parseLiveOddsSnapshot({
    schemaVersion: 1,
    provider: "Test Book",
    retrievedAt: "2026-12-26T09:00:00Z",
    quotes,
  }, AS_OF, EVALUATION);
}

describe("live bookmaker EV matching", () => {
  it("emits only a direct quote above fairOdds with positive unrounded EV", () => {
    const result = scanLiveValueBets(snapshot(), FIXTURE, [market()], AS_OF, EVALUATION);

    expect(result.issues).toEqual([]);
    expect(result.nonPositive).toEqual([]);
    expect(result.bets).toHaveLength(1);
    expect(result.bets[0]).toMatchObject({
      fixtureId: FIXTURE.fixtureId,
      marketId: "RES_1",
      bookmaker: "Test Book",
      bookmaker_odds: 3,
      fairOdds: 2.5,
      model_probability: 0.4,
      bookmaker_implied_probability: 1 / 3,
      positiveEV: true,
      settled: false,
    });
    expect(result.bets[0].expected_value).toBeCloseTo(0.2, 12);
    expect(result.bets[0].expected_value_percent).toBeCloseTo(20, 12);
    expect(result.bets[0].value_edge).toBeCloseTo(0.4 - 1 / 3, 12);
  });

  it("keeps high-probability markets whose displayed fairOdds rounds to 1", () => {
    const result = scanLiveValueBets(
      snapshot([rawQuote({ bookmaker_odds: 2 })]),
      FIXTURE,
      [market({ hitRate: 0.999, rawHitRate: 0.999, fairOdds: 1 })],
      AS_OF,
      EVALUATION,
    );

    expect(result.bets).toHaveLength(1);
    expect(result.bets[0].fairOdds).toBe(1);
    expect(result.bets[0].expected_value).toBeCloseTo(0.998, 12);
  });

  it("rejects equality with fairOdds and zero EV", () => {
    const result = scanLiveValueBets(
      snapshot([rawQuote({ bookmaker_odds: 2.5 })]),
      FIXTURE,
      [market({ hitRate: 0.4, fairOdds: 2.5 })],
      AS_OF,
      EVALUATION,
    );

    expect(result.bets).toEqual([]);
    expect(result.nonPositive).toHaveLength(1);
    expect(result.nonPositive[0].expected_value).toBeCloseTo(0, 12);
  });

  it("never lets rounded fairOdds turn a negative-EV quote into a bet", () => {
    const result = scanLiveValueBets(
      snapshot([rawQuote({ bookmaker_odds: 2.992 })]),
      FIXTURE,
      [market({ hitRate: 0.334, fairOdds: 2.99 })],
      AS_OF,
      EVALUATION,
    );

    expect(result.bets).toEqual([]);
    expect(result.nonPositive[0]).toMatchObject({
      bookmaker_odds: 2.992,
      fairOdds: 2.99,
    });
    expect(result.nonPositive[0].expected_value).toBeLessThan(0);
  });

  it("uses the unrounded engine probability at the rounding boundary", () => {
    const result = scanLiveValueBets(
      snapshot([rawQuote({ bookmaker_odds: 99.4001 })]),
      FIXTURE,
      [market({ hitRate: 0.0101, rawHitRate: 0.01006, fairOdds: 99.4 })],
      AS_OF,
      EVALUATION,
    );

    expect(result.bets).toEqual([]);
    expect(result.nonPositive[0].expected_value).toBeLessThan(0);
  });

  it("supports an exact market name when the ID is omitted, but rejects ambiguity", () => {
    const byName = snapshot([rawQuote({ marketId: undefined, market: "Match Result: Arsenal Win" })]);
    expect(scanLiveValueBets(byName, FIXTURE, [market()], AS_OF, EVALUATION).bets).toHaveLength(1);

    const ambiguous = snapshot([rawQuote({ marketId: undefined, market: "Match Result: Arsenal Win" })]);
    const result = scanLiveValueBets(
      ambiguous,
      FIXTURE,
      [market(), market({ id: "RES_2" })],
      AS_OF,
      EVALUATION,
    );
    expect(result.bets).toEqual([]);
    expect(result.issues[0].reason).toMatch(/ambiguous/);
  });

  it("fails closed on wrong fixture, selection, team identity, or rejected markets", () => {
    const cases = [
      snapshot([rawQuote({ fixtureId: "another-fixture" })]),
      snapshot([rawQuote({ selection: "Chelsea Win" })]),
      snapshot([rawQuote({ home: "Chelsea" })]),
      snapshot([rawQuote({ kickoff: "2026-12-26T16:00:00Z" })]),
    ];
    for (const input of cases) {
      const result = scanLiveValueBets(input, FIXTURE, [market()], AS_OF, EVALUATION);
      expect(result.bets).toEqual([]);
    }

    const rejected = scanLiveValueBets(
      snapshot(),
      FIXTURE,
      [market({ rejected: true, rejectReason: "test" })],
      AS_OF,
      EVALUATION,
    );
    expect(rejected.bets).toEqual([]);
    expect(rejected.issues[0].reason).toMatch(/no non-rejected/);
  });

  it("does not use odds from a fixture that has passed its causal cutoff", () => {
    const result = scanLiveValueBets(
      snapshot(),
      { ...FIXTURE, kickoff: "2026-12-26T09:00:00Z" },
      [market()],
      AS_OF,
      EVALUATION,
    );
    expect(result.bets).toEqual([]);
    expect(result.issues[0].reason).toMatch(/cutoff/);
  });
});

describe("live odds input validation", () => {
  it("requires a timezone-aware snapshot no later than as-of and evaluation", () => {
    expect(() => parseLiveOddsSnapshot({
      schemaVersion: 1,
      provider: "Test Book",
      retrievedAt: "2026-12-26",
      quotes: [rawQuote()],
    }, AS_OF, EVALUATION)).toThrow(/timezone/);

    expect(() => parseLiveOddsSnapshot({
      schemaVersion: 1,
      provider: "Test Book",
      retrievedAt: "2026-12-26T10:02:00Z",
      quotes: [rawQuote()],
    }, AS_OF, EVALUATION)).toThrow(/after --as-of/);
  });

  it("rejects invalid prices and aggregate rather than bookmaker providers", () => {
    expect(() => snapshot([rawQuote({ bookmaker_odds: 1 })])).toThrow(/greater than 1/);
    expect(() => parseLiveOddsSnapshot({
      schemaVersion: 1,
      provider: "Bzzoiro Consensus",
      retrievedAt: "2026-12-26T09:00:00Z",
      quotes: [rawQuote()],
    }, AS_OF, EVALUATION)).toThrow(/named bookmaker/);
  });

  it("rejects duplicate bookmaker/market quotes instead of choosing one arbitrarily", () => {
    expect(() => snapshot([rawQuote(), rawQuote({ bookmaker_odds: 3.1 })])).toThrow(/duplicate/);

    const byIdAndName = snapshot([
      rawQuote(),
      rawQuote({ marketId: undefined, market: "Match Result: Arsenal Win", bookmaker_odds: 3.1 }),
    ]);
    const result = scanLiveValueBets(byIdAndName, FIXTURE, [market()], AS_OF, EVALUATION);
    expect(result.bets).toEqual([]);
    expect(result.issues.some((issue) => issue.reason.includes("duplicate"))).toBe(true);
  });

  it("parses a raw file and retains its byte count and caller-supplied provenance hash", () => {
    const bytes = new TextEncoder().encode(JSON.stringify({
      schemaVersion: 1,
      provider: "Test Book",
      retrievedAt: "2026-12-26T09:00:00Z",
      quotes: [rawQuote()],
    }));
    const file = parseLiveOddsFile(bytes, AS_OF, EVALUATION, "abc123");
    expect(file.sha256).toBe("abc123");
    expect(file.bytes).toBe(bytes.byteLength);
    expect(file.snapshot.quotes[0].bookmakerOdds).toBe(3);
  });
});
