import { beforeEach, describe, expect, it, vi } from "vitest";
import { GET } from "./route";
import { settleAutoRouteResults, syncAutoRoutePredictions, type AutoSyncInput } from "@/lib/v4-predictor/autoPersistence";

const queryState = vi.hoisted(() => ({
  rows: [] as Array<Record<string, unknown>>,
  projection: null as Record<string, unknown> | null,
  orderBy: null as unknown,
  limit: null as number | null,
  inserted: [] as Array<Record<string, unknown>>,
  updated: [] as Array<Record<string, unknown>>,
  locks: 0,
}));

vi.mock("@/db", () => {
  const select = (projection?: Record<string, unknown>) => {
    if (projection) queryState.projection = projection;
    return {
      from: () => ({
        orderBy: (orderBy: unknown) => {
          queryState.orderBy = orderBy;
          return {
            limit: async (limit: number) => {
              queryState.limit = limit;
              return queryState.rows;
            },
          };
        },
        where: () => ({
          limit: async () => queryState.rows,
        }),
      }),
    };
  };
  const insert = () => ({
    values: (values: Record<string, unknown>) => ({
      returning: async () => {
        queryState.inserted.push(values);
        const row = {
          id: queryState.rows.length + 1,
          createdAt: new Date("2026-01-01T00:00:00Z"),
          ...values,
        };
        queryState.rows.push(row);
        return [{ id: row.id }];
      },
    }),
  });
  const update = () => ({
    set: (values: Record<string, unknown>) => ({
      where: async () => {
        queryState.updated.push(values);
        if (queryState.rows[0]) Object.assign(queryState.rows[0], values);
        return [];
      },
    }),
  });
  const tx = {
    execute: async () => {
      queryState.locks += 1;
      return [];
    },
    select,
    insert,
    update,
  };
  return {
    db: {
      select,
      insert,
      update,
      transaction: async (callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx),
    },
  };
});

vi.mock("@/db/schema", () => ({
  v4Predictions: {
    id: "id",
    matchweek: "matchweek",
    totalScore: "totalScore",
    createdAt: "createdAt",
    fixtures: "fixtures",
    predictions: "predictions",
    actuals: "actuals",
  },
}));

vi.mock("drizzle-orm", () => ({
  desc: (column: unknown) => ({ direction: "desc", column }),
  eq: (left: unknown, right: unknown) => ({ left, right }),
  sql: (strings: TemplateStringsArray, ...values: unknown[]) => ({ strings, values }),
}));

describe("V4 prediction persistence API", () => {
  beforeEach(() => {
    queryState.rows = [];
    queryState.projection = null;
    queryState.orderBy = null;
    queryState.limit = null;
    queryState.inserted = [];
    queryState.updated = [];
    queryState.locks = 0;
  });

  it("returns history and persists/settles only server-generated auto snapshots", async () => {
    const createdAt = new Date("2026-12-05T12:00:00Z");
    queryState.rows = [{ id: 7, matchweek: "MW 15", totalScore: 22, createdAt }];

    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual([
      {
        id: 7,
        matchweek: "MW 15",
        totalScore: 22,
        createdAt: createdAt.toISOString(),
      },
    ]);
    expect(queryState.projection).toEqual({
      id: "id",
      matchweek: "matchweek",
      totalScore: "totalScore",
      createdAt: "createdAt",
    });
    expect(Object.keys(queryState.projection ?? {})).not.toContain("fixtures");
    expect(queryState.orderBy).toEqual({ direction: "desc", column: "createdAt" });
    expect(queryState.limit).toBe(50);

    const originalDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgresql://offline-test";
    try {
      queryState.rows = [];
      const prediction = {
        Match: "Arsenal vs Chelsea",
        Category: "GLOBAL EV",
        Prediction: "2-1",
        Target_Pts: 20,
      };
      const input: AutoSyncInput = {
        week: 1,
        fixtures: [{
          home: "Arsenal",
          away: "Chelsea",
          kickoffAt: "2026-02-01T15:00:00Z",
          state: "pre",
        }],
        predictions: [prediction],
        actuals: [null],
        now: new Date("2026-01-01T00:00:00Z"),
      };

      const saved = await syncAutoRoutePredictions(input);
      expect(saved).toMatchObject({ status: "persisted", id: 1 });
      expect(queryState.inserted).toHaveLength(1);
      expect(queryState.inserted[0]).toMatchObject({
        matchweek: "2025-26:MW1",
        actuals: null,
        totalScore: null,
        predictions: [prediction],
      });
      expect(queryState.inserted[0].fixtures).toEqual([{
        home: "Arsenal",
        away: "Chelsea",
        kickoffAt: "2026-02-01T15:00:00.000Z",
      }]);

      const repeated = await syncAutoRoutePredictions(input);
      expect(repeated).toMatchObject({ status: "existing", id: 1 });
      expect(queryState.inserted).toHaveLength(1);

      const settled = await settleAutoRouteResults({
        week: input.week,
        fixtures: [{ ...input.fixtures[0], state: "post" }],
        actuals: [[2, 1]],
        now: input.now,
      });
      expect(settled).toMatchObject({ status: "settled", id: 1, totalScore: 20 });
      expect(queryState.rows[0].predictions).toEqual([prediction]);
      expect(queryState.rows[0].actuals).toEqual([[2, 1]]);
      expect(queryState.rows[0].totalScore).toBe(20);
      expect(queryState.locks).toBe(3);
    } finally {
      if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  it("keeps V8 snapshots and settlement in a separate matchweek namespace", async () => {
    const originalDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgresql://offline-test";
    queryState.rows = [];
    queryState.inserted = [];
    queryState.updated = [];
    const prediction = {
      Match: "Arsenal vs Chelsea",
      Category: "V8: NO-CHEAT ENSEMBLE",
      Prediction: "2-1",
      Target_Pts: 20,
    };
    const input: AutoSyncInput = {
      week: 1,
      model: "v8",
      fixtures: [{
        home: "Arsenal",
        away: "Chelsea",
        kickoffAt: "2026-02-01T15:00:00Z",
        state: "pre",
      }],
      predictions: [prediction],
      actuals: [null],
      now: new Date("2026-01-01T00:00:00Z"),
    };
    try {
      expect(await syncAutoRoutePredictions(input)).toMatchObject({ status: "persisted" });
      expect(queryState.inserted[0]?.matchweek).toBe("2025-26:MW1:v8");
      expect(await settleAutoRouteResults({
        week: 1,
        model: "v8",
        fixtures: [{ ...input.fixtures[0], state: "post" }],
        actuals: [[2, 1]],
        now: input.now,
      })).toMatchObject({ status: "settled", totalScore: 20 });
      expect(queryState.rows[0]?.matchweek).toBe("2025-26:MW1:v8");
      expect(queryState.rows[0]?.totalScore).toBe(20);
    } finally {
      if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  it("rejects prediction identity and model-category mismatches at both persistence boundaries", async () => {
    const originalDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgresql://offline-test";
    const prediction = {
      Match: "Arsenal vs Chelsea",
      Category: "V8: NO-CHEAT ENSEMBLE",
      Prediction: "2-1",
      Target_Pts: 20,
    };
    const input: AutoSyncInput = {
      week: 1,
      model: "v8",
      fixtures: [{
        home: "Arsenal",
        away: "Chelsea",
        kickoffAt: "2026-02-01T15:00:00Z",
        state: "pre",
      }],
      predictions: [prediction],
      actuals: [null],
      now: new Date("2026-01-01T00:00:00Z"),
    };
    const reset = () => {
      queryState.rows = [];
      queryState.inserted = [];
      queryState.updated = [];
    };
    try {
      reset();
      expect(await syncAutoRoutePredictions({
        ...input,
        predictions: [{ ...prediction, Match: "Liverpool vs Everton" }],
      })).toMatchObject({ status: "error", reason: "invalid_auto_route_payload" });
      expect(queryState.inserted).toHaveLength(0);

      reset();
      expect(await syncAutoRoutePredictions({
        ...input,
        predictions: [{ ...prediction, Category: "GLOBAL EV" }],
      })).toMatchObject({ status: "error", reason: "invalid_auto_route_payload" });
      expect(queryState.inserted).toHaveLength(0);

      reset();
      expect(await syncAutoRoutePredictions(input)).toMatchObject({ status: "persisted" });
      queryState.rows[0]!.predictions = [{ ...prediction, Match: "Liverpool vs Everton" }];
      expect(await settleAutoRouteResults({
        week: 1,
        model: "v8",
        fixtures: [{ ...input.fixtures[0], state: "post" }],
        actuals: [[2, 1]],
        now: input.now,
      })).toMatchObject({ status: "skipped", reason: "invalid_saved_snapshot" });
      expect(queryState.updated).toHaveLength(0);
    } finally {
      if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });

  it("keeps provider results aligned when a post-match slate is reordered", async () => {
    const originalDatabaseUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = "postgresql://offline-test";
    const input: AutoSyncInput = {
      week: 1,
      model: "v8",
      fixtures: [
        { home: "Arsenal", away: "Chelsea", kickoffAt: "2026-02-01T15:00:00Z", state: "pre" },
        { home: "Liverpool", away: "Everton", kickoffAt: "2026-02-02T15:00:00Z", state: "pre" },
      ],
      predictions: [
        { Match: "Arsenal vs Chelsea", Category: "V8: NO-CHEAT ENSEMBLE", Prediction: "2-1", Target_Pts: 20 },
        { Match: "Liverpool vs Everton", Category: "V8: NO-CHEAT ENSEMBLE", Prediction: "0-2", Target_Pts: 20 },
      ],
      actuals: [null, null],
      now: new Date("2026-01-01T00:00:00Z"),
    };
    try {
      expect(await syncAutoRoutePredictions(input)).toMatchObject({ status: "persisted" });
      expect(await settleAutoRouteResults({
        week: 1,
        model: "v8",
        fixtures: [
          { ...input.fixtures[1], state: "post" },
          { ...input.fixtures[0], state: "post" },
        ],
        actuals: [[0, 2], [2, 1]],
        now: input.now,
      })).toMatchObject({ status: "settled", totalScore: 40 });
      expect(queryState.rows[0]?.actuals).toEqual([[2, 1], [0, 2]]);
    } finally {
      if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = originalDatabaseUrl;
    }
  });
});
