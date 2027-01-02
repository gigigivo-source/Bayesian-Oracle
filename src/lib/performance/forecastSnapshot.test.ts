import { describe, expect, it } from "vitest";
import type { EngineResult } from "@/lib/engine/types";
import {
  buildForecastSnapshotCandidate,
  mergeForecastSnapshotWithProjection,
  stableForecastJson,
  type ForecastSnapshotInput,
} from "./forecastSnapshot";
import type { PerformanceRow } from "@/db/schema";

const NOW = new Date("2026-12-12T12:00:00.000Z");

function forecastInput(rankingMode: ForecastSnapshotInput["rankingMode"] = "A"): ForecastSnapshotInput {
  const prediction = {
    match: { homeTeam: "Arsenal", awayTeam: "Chelsea", date: "2026-12-12", dataCompletenessScore: 84 },
    input: {},
    lambdas: {},
    agents: [],
    markets: [],
    top1: [],
    top3: [],
    top5: [],
    safeMode: [],
    ultraSafe: [],
    rejected: [],
    familyCounts: { Goals: 1 },
    calibrationNotes: [],
    generatedAt: "2026-12-12T12:00:00.000Z",
    top10: [{
      name: "Total Goals O/U 2.5",
      selection: "Over 2.5",
      hitRate: 0.82,
      family: "Goals",
      fairOdds: 1.22,
      marketOdds: null,
      factors: { Poisson: 0.82 },
    }],
    totalMarkets: 15,
    qualifiedMarkets: 10,
    lowConfidence: false,
    deepStats: {
      sources: [
        { name: "Provider B", trust: 0.8, coverage: "partial" },
        { name: "Provider A", trust: 0.9, coverage: "full" },
      ],
      provenance: {
        hasUsableEvidence: true,
        dataQuality: "Real",
        status: "qualified",
        reason: null,
        advancedEvidence: { qualified: true, missing: [] },
        fields: { home: {}, away: {} },
        statsLookup: {
          status: "complete",
          reason: null,
          sourcesAttempted: ["Provider B", "Provider A"],
          sourcesContributed: ["Provider B", "Provider A"],
          fieldStatuses: {},
        },
      },
    },
  } as unknown as EngineResult & { lowConfidence?: boolean };

  return {
    fixture: {
      state: "pre",
      eventId: "event-123",
      kickoffAt: "2026-12-12T13:00:00.000Z",
      matchLabel: "Arsenal vs Chelsea",
      homeTeam: "Arsenal",
      awayTeam: "Chelsea",
      league: "Premier League",
      leagueSlug: "eng.1",
      competitionName: "Premier League",
      matchDate: "2026-12-12",
    },
    rankingMode,
    prediction,
    modelVersion: "oracle-test-v1",
  };
}

describe("immutable ranking forecast candidate", () => {
  it("creates distinct mode keys for A–E and stable idempotency hashes", () => {
    const modes = ["A", "B", "C", "D", "E"] as const;
    const candidates = modes.map((mode) => buildForecastSnapshotCandidate(forecastInput(mode), NOW));
    expect(candidates.every(Boolean)).toBe(true);
    expect(candidates.map((candidate) => `${candidate!.eventId}:${candidate!.rankingMode}`)).toEqual([
      "event-123:A", "event-123:B", "event-123:C", "event-123:D", "event-123:E",
    ]);
    expect(new Set(candidates.map((candidate) => candidate!.snapshotHash)).size).toBe(5);

    const replay = buildForecastSnapshotCandidate(forecastInput("A"), new Date(NOW.getTime() + 1_000));
    expect(replay?.snapshotHash).toBe(candidates[0]?.snapshotHash);
    expect(replay?.capturedAt).not.toEqual(candidates[0]?.capturedAt);
  });

  it("does not capture an empty Rank E result as a pick or a miss", () => {
    const input = forecastInput("E");
    input.prediction.top1 = [];
    input.prediction.top3 = [];
    input.prediction.top5 = [];
    input.prediction.top10 = [];

    expect(buildForecastSnapshotCandidate(input, NOW)).toBeNull();
  });

  it("refuses to freeze an informational A–D fallback pick", () => {
    const input = forecastInput();
    const pick = {
      ...input.prediction.top10[0],
      id: "statistical-fallback",
      status: "PROVISIONAL",
      degraded: true,
      degradationReason: "Strict Vault integrity evidence was missing.",
    } as EngineResult["markets"][number];
    input.prediction.markets = [pick];
    input.prediction.top1 = [pick];
    input.prediction.top3 = [pick];
    input.prediction.top5 = [pick];
    input.prediction.top10 = [pick];

    expect(buildForecastSnapshotCandidate(input, NOW)).toBeNull();
  });

  it("strips unsupported Double Chance from the frozen prediction and display rows", () => {
    const input = forecastInput();
    const supported = input.prediction.top10[0];
    const dc = { ...supported, name: "Double Chance 1X", selection: "1X" };
    input.prediction.markets = [dc];
    input.prediction.top1 = [dc];
    input.prediction.top3 = [dc, supported];
    input.prediction.top5 = [dc, supported];
    input.prediction.top10 = [dc, supported];
    input.prediction.safeMode = [dc];
    input.prediction.ultraSafe = [dc];
    input.prediction.rejected = [];
    input.prediction.familyCounts = { Result: 1, Goals: 1 };
    input.prediction.totalMarkets = 2;
    input.prediction.qualifiedMarkets = 2;
    input.prediction.calibrationNotes = [];

    const candidate = buildForecastSnapshotCandidate(input, NOW)!;
    const payload = candidate.forecastPayload as {
      prediction: EngineResult;
      top10Detail: Array<{ name: string }>;
    };

    expect(payload.prediction.markets.every((market) => !/double\s+chance/i.test(market.name))).toBe(true);
    expect(payload.prediction.top10.every((market) => !/double\s+chance/i.test(market.name))).toBe(true);
    expect(payload.top10Detail.map((market) => market.name)).toEqual(["Total Goals O/U 2.5"]);
    expect(payload.prediction.top10[0]?.marketOdds).toBeUndefined();
    expect(payload.prediction.top10[0]?.valueEdge).toBeUndefined();
  });

  it("canonicalizes object-key order and refuses captures at or after kickoff", () => {
    expect(stableForecastJson({ b: 2, a: { y: 1, x: 0 } })).toBe(
      stableForecastJson({ a: { x: 0, y: 1 }, b: 2 }),
    );
    expect(buildForecastSnapshotCandidate(forecastInput(), new Date("2026-12-12T13:00:00.000Z"))).toBeNull();
    expect(buildForecastSnapshotCandidate({
      ...forecastInput(),
      fixture: { ...forecastInput().fixture, state: "post" },
    }, NOW)).toBeNull();
  });

  it("builds captures anytime before kickoff and carries the quality score", () => {
    const input = forecastInput();

    // The rounded prediction quality score drives the strictly-higher
    // append gate that picks the Official Pre-Match Lock.
    expect(buildForecastSnapshotCandidate(input, NOW)?.dataCompletenessScore).toBe(84);

    // No timing window: even an early projection days ahead is eligible —
    // a later, better score simply appends and outranks it.
    const early = new Date(NOW.getTime() - 13 * 60 * 60 * 1000);
    expect(buildForecastSnapshotCandidate(input, early)).not.toBeNull();
    const farAhead = new Date(NOW.getTime() - 7 * 24 * 60 * 60 * 1000);
    expect(buildForecastSnapshotCandidate(input, farAhead)).not.toBeNull();
  });

  it("combines frozen pick fields with mutable settlement outcomes without changing the snapshot", () => {
    const candidate = buildForecastSnapshotCandidate(forecastInput("B"), NOW)!;
    const frozenBefore = structuredClone(candidate.forecastPayload);
    const projection = {
      id: 9,
      eventId: "event-123",
      matchLabel: "legacy/mutable label",
      homeTeam: "Old home",
      awayTeam: "Old away",
      league: "Old league",
      leagueSlug: "eng.1",
      competitionName: "Old league",
      matchDate: "2026-12-12",
      homeScore: 0,
      awayScore: 0,
      actualResultStatus: "verified",
      actualResultSource: "espn-summary",
      actualResultVerifiedAt: new Date("2026-12-12T15:00:00.000Z"),
      actualResultReason: null,
      totalPicks: 1,
      hits: 1,
      misses: 0,
      pending: 0,
      accuracy: 1,
      top10Detail: [{
        name: "Total Goals O/U 2.5",
        selection: "Over 2.5",
        hitRate: 0.01,
        family: "mutated",
        outcome: "HIT",
      }],
      lowConfidence: true,
      rankingMode: "B",
      isPreMatch: true,
      forecastSnapshotId: 44,
      feature: null,
      market: null,
      selection: null,
      outcome: "win",
      hitRate: null,
      confidence: null,
      settledAt: new Date("2026-12-12T15:00:00.000Z"),
      createdAt: new Date("2026-12-12T12:00:00.000Z"),
    } as unknown as PerformanceRow;
    const snapshot = {
      id: 44,
      eventId: candidate.eventId,
      rankingMode: candidate.rankingMode,
      forecastPayload: candidate.forecastPayload,
    };

    const merged = mergeForecastSnapshotWithProjection(snapshot, projection);
    const [pick] = merged.top10Detail as Array<Record<string, unknown>>;
    expect(merged.matchLabel).toBe("Arsenal vs Chelsea");
    expect(merged.rankingMode).toBe("B");
    expect(merged.hits).toBe(1);
    expect(merged.actualResultStatus).toBe("verified");
    expect(merged.homeScore).toBe(0);
    expect(pick).toMatchObject({ hitRate: 0.82, family: "Goals", outcome: "HIT" });
    expect(candidate.forecastPayload).toEqual(frozenBefore);
  });
});
