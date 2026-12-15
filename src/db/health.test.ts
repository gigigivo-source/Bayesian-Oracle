import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ query: vi.fn() }));

vi.mock("./index", () => ({
  pool: { query: mocks.query },
}));

import { findMissingDatabaseColumns } from "./health";

describe("database schema readiness contract", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("returns the missing columns reported by PostgreSQL", async () => {
    const missing = [
      { table_name: "performance_log", column_name: "ranking_mode" },
      { table_name: "ranking_forecast_snapshots", column_name: "snapshot_hash" },
    ];
    mocks.query.mockResolvedValue({ rows: missing });

    await expect(findMissingDatabaseColumns()).resolves.toEqual(missing);

    const statement = mocks.query.mock.calls[0]?.[0] as string;
    expect(statement).toContain("information_schema.columns");
    expect(statement).toContain("('performance_log', 'ranking_mode')");
    expect(statement).toContain("('saved_slips', 'ranking_mode')");
    expect(statement).toContain("('value_bet_log', 'ranking_mode')");
    expect(statement).toContain("('predictions', 'ranking_mode')");
    expect(statement).toContain("('ranking_forecast_snapshots', 'snapshot_hash')");
    expect(statement).toContain("('performance_log', 'forecast_snapshot_id')");
    expect(statement).toContain("('predictions', 'forecast_snapshot_id')");
  });
});
