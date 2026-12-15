import { describe, expect, it } from "vitest";
import {
  assessLegacySlipForRecovery,
  buildLegacySlipRecoveryTrackingKey,
  type LegacySlipAudit,
  type LegacySlipRecord,
} from "./legacySlipRecovery";
import { isVerifiedBookmakerTrackingKey } from "./accumulatorPricing";

const DAY = "2024-05-12";
const LEGACY_KEY = `accumulator:${DAY}:B:highhit:Safe Double`;

function makeLeg(overrides: Record<string, unknown> = {}) {
  return {
    matchLabel: "Arsenal vs Chelsea",
    league: "Premier League",
    leagueSlug: "eng.1",
    date: DAY,
    homeTeam: "Arsenal",
    awayTeam: "Chelsea",
    marketName: "Total Goals O/U 2.5",
    selection: "Under",
    hitRate: 0.8,
    fairOdds: 1.25,
    fixtureId: "fixture-1",
    odds: 1.8,
    bookOdds: 1.8,
    bookProvider: "Example Sportsbook",
    oddsSource: "book",
    rankingMode: "B",
    ...overrides,
  };
}

function makeAudit(
  status: "won" | "lost" | "void",
  legResults: unknown[],
  overrides: Partial<LegacySlipAudit> = {},
): LegacySlipAudit {
  const outcomes = legResults.map((leg) => (leg as { outcome?: string }).outcome);
  return {
    status,
    totalLegs: 2,
    wonLegs: outcomes.filter((value) => value === "won").length,
    lostLegs: outcomes.filter((value) => value === "lost").length,
    voidLegs: outcomes.filter((value) => value === "void").length,
    combinedOdds: status === "won" ? 2.4 : status === "void" ? 1 : 3.6,
    stake: 10,
    returnAmount: status === "won" ? 24 : status === "void" ? 10 : 0,
    pnl: status === "won" ? 14 : status === "void" ? 0 : -10,
    legResults,
    ...overrides,
  };
}

function makeRecord(overrides: Partial<LegacySlipRecord> = {}): LegacySlipRecord {
  return {
    id: 41,
    name: `Safe Double · ${DAY}`,
    slipType: "highhit",
    picks: [
      makeLeg(),
      makeLeg({
        matchLabel: "Milan vs Roma",
        fixtureId: "fixture-2",
        hitRate: 0.75,
        bookOdds: 4 / 3,
        odds: 4 / 3,
      }),
    ],
    combinedOdds: 2.4,
    combinedProb: 0.6,
    stake: 10,
    status: "pending",
    rankingMode: "B",
    isPreMatch: true,
    preMatchColumnPresent: true,
    trackingKey: LEGACY_KEY,
    trackingKeyColumnPresent: true,
    createdAt: new Date(`${DAY}T12:00:00.000Z`),
    audit: null,
    ...overrides,
  };
}

function makeAuditedLeg(overrides: Record<string, unknown> = {}) {
  return {
    ...makeLeg(),
    odds: 1.8,
    bookOdds: 1.8,
    oddsSource: "book",
    outcome: "won",
    ...overrides,
  };
}

describe("assessLegacySlipForRecovery", () => {
  it("accepts the exact historical server key when each direct quote and the combined price agree", () => {
    const result = assessLegacySlipForRecovery(makeRecord());
    expect(result.eligible).toBe(true);
    if (!result.eligible) return;
    expect(result.proof.bookmaker).toBe("example sportsbook");
    expect(result.proof.combinedBookOdds).toBeCloseTo(2.4, 10);
    expect(result.proof.auditChecked).toBe(false);

    const recoveredKey = buildLegacySlipRecoveryTrackingKey(makeRecord(), result.proof);
    expect(recoveredKey).toMatch(/^book-v1:legacy-recovered:41:[a-f0-9]{20}$/);
    expect(isVerifiedBookmakerTrackingKey(recoveredKey)).toBe(true);
  });

  it("rejects rows without a legacy server-generated tracking key", () => {
    expect(assessLegacySlipForRecovery(makeRecord({ trackingKey: null })))
      .toMatchObject({ eligible: false, reason: "missing_server_tracking_key" });
    expect(assessLegacySlipForRecovery(makeRecord({ trackingKey: "manual:custom-slip" })))
      .toMatchObject({ eligible: false, reason: "not_a_supported_legacy_server_key" });
  });

  it("fails closed when the database schema has no tracking_key column", () => {
    expect(assessLegacySlipForRecovery(makeRecord({ trackingKey: null, trackingKeyColumnPresent: false })))
      .toMatchObject({ eligible: false, reason: "tracking_key_column_missing_no_server_lineage" });
  });

  it("does not reinterpret current verified namespaces as legacy rows", () => {
    expect(assessLegacySlipForRecovery(makeRecord({ trackingKey: "book-v1:manual:already-verified" })))
      .toMatchObject({ eligible: false, reason: "not_a_supported_legacy_server_key" });
    expect(assessLegacySlipForRecovery(makeRecord({ trackingKey: "daily-value:2024-05-12:eng.1:B" })))
      .toMatchObject({ eligible: false, reason: "not_a_supported_legacy_server_key" });
  });

  it("supports legacy DBs without is_pre_match only when the server key and leg dates prove prematch", () => {
    const withoutColumn = makeRecord({ isPreMatch: null, preMatchColumnPresent: false });
    const result = assessLegacySlipForRecovery(withoutColumn);
    expect(result).toMatchObject({
      eligible: true,
      proof: { preMatchEvidence: "server_key_and_fixture_dates" },
    });

    const backdatedLegs = [
      makeLeg(),
      makeLeg({ fixtureId: "fixture-2", date: "2024-05-11", hitRate: 0.75, bookOdds: 4 / 3, odds: 4 / 3 }),
    ];
    expect(assessLegacySlipForRecovery({ ...withoutColumn, picks: backdatedLegs }))
      .toMatchObject({ eligible: false, reason: "leg_2_date_precedes_server_key_day" });
  });

  it("rejects client-claimed or missing direct quote lineage", () => {
    const modelPrice = makeRecord({ picks: [makeLeg({ oddsSource: "model_derived" }), makeLeg({ fixtureId: "fixture-2" })] });
    expect(assessLegacySlipForRecovery(modelPrice)).toMatchObject({ eligible: false, reason: "leg_1_is_not_tagged_as_a_direct_book_quote" });

    const noProvider = makeRecord({ picks: [makeLeg({ bookProvider: null }), makeLeg({ fixtureId: "fixture-2" })] });
    expect(assessLegacySlipForRecovery(noProvider)).toMatchObject({ eligible: false, reason: "leg_1_has_no_named_book_provider" });

    const badOdds = makeRecord({ picks: [makeLeg({ bookOdds: 0 }), makeLeg({ fixtureId: "fixture-2" })] });
    expect(assessLegacySlipForRecovery(badOdds)).toMatchObject({ eligible: false, reason: "leg_1_has_no_valid_book_odds" });
  });

  it("rejects conflicting odds, mixed bookmakers, and model or aggregate provider names", () => {
    const conflicting = makeRecord({ picks: [makeLeg({ odds: 1.9 }), makeLeg({ fixtureId: "fixture-2" })] });
    expect(assessLegacySlipForRecovery(conflicting)).toMatchObject({ eligible: false, reason: "leg_1_odds_fields_conflict" });

    const mixed = makeRecord({ picks: [makeLeg(), makeLeg({ fixtureId: "fixture-2", bookProvider: "Another Book" })] });
    expect(assessLegacySlipForRecovery(mixed)).toMatchObject({ eligible: false, reason: "legs_do_not_share_one_named_bookmaker" });

    const aggregate = makeRecord({ picks: [makeLeg({ bookProvider: "The Odds API · Example Sportsbook" }), makeLeg({ fixtureId: "fixture-2", bookProvider: "The Odds API · Example Sportsbook" })] });
    expect(assessLegacySlipForRecovery(aggregate)).toMatchObject({ eligible: false, reason: "leg_1_provider_is_aggregate_or_placeholder" });
  });

  it("requires exact fixture identity and one leg per fixture", () => {
    const duplicate = makeRecord({ picks: [makeLeg(), makeLeg({ marketName: "Both Teams To Score", fixtureId: "fixture-1" })] });
    expect(assessLegacySlipForRecovery(duplicate)).toMatchObject({ eligible: false, reason: "leg_2_duplicates_a_fixture" });

    const missingIdentity = makeRecord({ picks: [makeLeg({ fixtureId: "" }), makeLeg({ fixtureId: "fixture-2" })] });
    expect(assessLegacySlipForRecovery(missingIdentity)).toMatchObject({ eligible: false, reason: "leg_1_missing_fixture_or_market_identity" });
  });

  it("rejects saved combined price or probability when it diverges from the legs", () => {
    expect(assessLegacySlipForRecovery(makeRecord({ combinedOdds: 2.5 })))
      .toMatchObject({ eligible: false, reason: "combined_odds_do_not_match_leg_quotes" });
    expect(assessLegacySlipForRecovery(makeRecord({ combinedProb: 0.61 })))
      .toMatchObject({ eligible: false, reason: "saved_combined_probability_does_not_match_legs" });
  });

  it("rejects mismatched key metadata, non-prematch rows, and current book-v1 keys", () => {
    expect(assessLegacySlipForRecovery(makeRecord({ rankingMode: "A" })))
      .toMatchObject({ eligible: false, reason: "ranking_mode_mismatch" });
    expect(assessLegacySlipForRecovery(makeRecord({ isPreMatch: false })))
      .toMatchObject({ eligible: false, reason: "not_marked_pre_match" });
    expect(assessLegacySlipForRecovery(makeRecord({ trackingKey: `${LEGACY_KEY}:book-v1` })))
      .toMatchObject({ eligible: false, reason: "not_a_supported_legacy_server_key" });
  });

  it("requires immutable settlement evidence for a settled win or void", () => {
    expect(assessLegacySlipForRecovery(makeRecord({ status: "won", combinedOdds: 2.4 })))
      .toMatchObject({ eligible: false, reason: "settlement_audit_required" });
    expect(assessLegacySlipForRecovery(makeRecord({ status: "void", combinedOdds: 1 })))
      .toMatchObject({ eligible: false, reason: "settlement_audit_required" });
  });

  it("accepts a winning row only when its settlement audit agrees with the original legs and effective odds", () => {
    const legs = [
      makeAuditedLeg(),
      makeAuditedLeg({
        matchLabel: "Milan vs Roma",
        fixtureId: "fixture-2",
        hitRate: 0.75,
        odds: 4 / 3,
        bookOdds: 4 / 3,
        outcome: "void",
      }),
    ];
    const audit = makeAudit("won", legs, { combinedOdds: 1.8, returnAmount: 18, pnl: 8 });
    const result = assessLegacySlipForRecovery(makeRecord({ status: "won", combinedOdds: 1.8, audit, picks: [
      makeLeg(),
      makeLeg({ matchLabel: "Milan vs Roma", fixtureId: "fixture-2", hitRate: 0.75, bookOdds: 4 / 3, odds: 4 / 3 }),
    ] }));
    expect(result).toMatchObject({ eligible: true, proof: { auditChecked: true, combinedBookOdds: 2.4 } });

    const corruptAudit = { ...audit, combinedOdds: 2.4 };
    expect(assessLegacySlipForRecovery(makeRecord({ status: "won", combinedOdds: 2.4, audit: corruptAudit, picks: [
      makeLeg(),
      makeLeg({ matchLabel: "Milan vs Roma", fixtureId: "fixture-2", hitRate: 0.75, bookOdds: 4 / 3, odds: 4 / 3 }),
    ] }))).toMatchObject({ eligible: false, reason: "settlement_audit_effective_odds_mismatch" });
  });

  it("rejects an audit whose stored leg quote or outcome differs from the source pick", () => {
    const legResults = [
      makeAuditedLeg(),
      makeAuditedLeg({ fixtureId: "fixture-2", odds: 4 / 3, bookOdds: 4 / 3, outcome: "won" }),
    ];
    const audit = makeAudit("won", legResults);
    const mismatchedQuote = {
      ...audit,
      combinedOdds: 2.4,
      returnAmount: 24,
      pnl: 14,
      legResults: [legResults[0], { ...legResults[1], bookProvider: "Another Book" }],
    };
    expect(assessLegacySlipForRecovery(makeRecord({ status: "won", combinedOdds: 2.4, audit: mismatchedQuote })))
      .toMatchObject({ eligible: false, reason: "settlement_audit_quote_mismatch" });
  });
});
