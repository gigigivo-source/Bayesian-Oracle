import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ findMissingDatabaseColumns: vi.fn() }));

vi.mock("@/db/health", () => ({
  findMissingDatabaseColumns: mocks.findMissingDatabaseColumns,
}));

import { GET } from "./route";

describe("GET /api/health", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("reports ready only when the ranking schema contract is present", async () => {
    mocks.findMissingDatabaseColumns.mockResolvedValue([]);

    const response = await GET();

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("cache-control")).toBe("no-store");
  });

  it("returns 503 when required ranking or snapshot columns are missing", async () => {
    mocks.findMissingDatabaseColumns.mockResolvedValue([
      { table_name: "performance_log", column_name: "ranking_mode" },
    ]);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await GET();

    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false });
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(log).toHaveBeenCalledWith(
      "[health] Database schema is not ready; missing: performance_log.ranking_mode",
    );
    log.mockRestore();
  });

  it("returns a generic 503 if the database cannot be reached", async () => {
    mocks.findMissingDatabaseColumns.mockRejectedValue(
      Object.assign(new Error("connection string contains private credentials"), { code: "ECONNREFUSED" }),
    );
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const response = await GET();

    expect(response.status).toBe(503);
    const body = await response.json();
    expect(body).toEqual({ ok: false });
    expect(JSON.stringify(body)).not.toContain("private credentials");
    expect(log).toHaveBeenCalledWith("[health] Database readiness check failed (ECONNREFUSED)");
    log.mockRestore();
  });
});
