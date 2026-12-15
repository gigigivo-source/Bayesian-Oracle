import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  insert: vi.fn(),
  values: vi.fn(),
  onConflictDoNothing: vi.fn(),
  returning: vi.fn(),
  conflictOptions: [] as Array<Record<string, unknown>>,
  insertedValues: [] as unknown[],
  results: [] as Array<Array<{ id: number }>>,
}));

vi.mock("@/db", () => ({ db: { insert: mocks.insert } }));

import { dailyPicks, performanceLog } from "@/db/schema";
import {
  insertDailyPickIfAbsent,
  insertFeaturePerformancePickIfAbsent,
} from "./pickWrites";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.conflictOptions.length = 0;
  mocks.insertedValues.length = 0;
  mocks.results.length = 0;
  mocks.insert.mockReturnValue({ values: mocks.values });
  mocks.values.mockImplementation((row: unknown) => {
    mocks.insertedValues.push(row);
    return { onConflictDoNothing: mocks.onConflictDoNothing };
  });
  mocks.onConflictDoNothing.mockImplementation((options: Record<string, unknown>) => {
    mocks.conflictOptions.push(options);
    return { returning: mocks.returning };
  });
  mocks.returning.mockImplementation(async () => mocks.results.shift() ?? []);
});

describe("database-bound pick idempotency", () => {
  it("uses the fixture event ID as the daily-pick key and reports concurrent conflicts", async () => {
    mocks.results.push([{ id: 21 }], []);
    const row = {
      pickDate: "2026-12-12",
      match: "Arsenal vs Chelsea",
      league: "Premier League",
      leagueSlug: "eng.1",
      eventId: "espn:fixture-21",
      picks: [],
      hits: 0,
      misses: 0,
      pending: 0,
      status: "settled",
    };

    expect(await insertDailyPickIfAbsent(row)).toBe(true);
    expect(await insertDailyPickIfAbsent({ ...row, pickDate: "2026-12-13" })).toBe(false);
    expect(mocks.insertedValues).toHaveLength(2);
    expect(mocks.conflictOptions).toHaveLength(2);
    for (const options of mocks.conflictOptions) {
      expect(options.target).toBe(dailyPicks.eventId);
      expect(options.where).toBeDefined();
    }
  });

  it("uses event, feature, market and selection as the feature-pick key", async () => {
    mocks.results.push([{ id: 34 }], []);
    const row = {
      eventId: "espn:fixture-34",
      matchLabel: "Arsenal vs Chelsea",
      homeTeam: "Arsenal",
      awayTeam: "Chelsea",
      league: "Premier League",
      leagueSlug: "eng.1",
      competitionName: "Premier League",
      matchDate: "2026-12-12",
      homeScore: null,
      awayScore: null,
      actualResultStatus: "pending",
      totalPicks: 1,
      hits: 0,
      misses: 0,
      pending: 0,
      accuracy: 0,
      top10Detail: [],
      lowConfidence: false,
      rankingMode: "F",
      isPreMatch: true,
      feature: "first5",
      market: "Goal in First 5 Minutes",
      selection: "Yes",
      outcome: "pending",
      hitRate: 0.82,
      confidence: "HIGH",
    };

    expect(await insertFeaturePerformancePickIfAbsent(row)).toBe(true);
    expect(await insertFeaturePerformancePickIfAbsent(row)).toBe(false);
    expect(mocks.insertedValues).toHaveLength(2);
    expect(mocks.conflictOptions).toHaveLength(2);
    for (const options of mocks.conflictOptions) {
      expect(options.target).toEqual([
        performanceLog.eventId,
        performanceLog.feature,
        performanceLog.market,
        performanceLog.selection,
      ]);
      expect(options.where).toBeDefined();
    }
  });
});
