import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { db, pool } from "@/db";
import { predictions } from "@/db/schema";
import { sql } from "drizzle-orm";
import {
  countPendingDiagnosticBackgroundWork,
  diagnosticCacheMap,
  diagnosticModeFromRequest,
  diagnosticObservations,
  diagnosticSuppressedWrites,
  isDiagnosticReadOnly,
  recordDiagnosticBackgroundObservation,
  recordDiagnosticObservation,
  runDiagnosticReadOnly,
  waitForDiagnosticBackgroundWork,
  withDiagnosticLabel,
} from "./diagnosticReadOnly";

describe("diagnostic read-only scope", () => {
  it("suppresses cache mutations and records them without changing stored values", async () => {
    const cache = diagnosticCacheMap<string, number>();
    cache.set("key", 1);

    await runDiagnosticReadOnly("live", async () => {
      expect(isDiagnosticReadOnly()).toBe(true);
      cache.set("key", 2);
      expect(cache.delete("key")).toBe(false);
      cache.clear();
      expect(cache.get("key")).toBe(1);
      expect(diagnosticSuppressedWrites()).toHaveLength(3);
    }, { databaseClient: {} as PoolClient });

    expect(isDiagnosticReadOnly()).toBe(false);
    expect(cache.get("key")).toBe(1);
    cache.set("key", 3);
    expect(cache.get("key")).toBe(3);
  });

  it("keeps observations scoped and supports nested selector labels", async () => {
    await runDiagnosticReadOnly("frozen", async () => {
      withDiagnosticLabel("E.A", () => {
        recordDiagnosticObservation("selector.integrity", { inputCount: 2, outputCount: 0 });
      });
      expect(diagnosticObservations()).toEqual([
        { label: "E.A", kind: "selector.integrity", data: { inputCount: 2, outputCount: 0 } },
      ]);
    }, { databaseClient: {} as PoolClient });
    expect(diagnosticObservations()).toEqual([]);
  });

  it("uses the verified client for pool reads and refuses pool writes", async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ value: 1 }] });
    const client = { query } as unknown as PoolClient;
    await runDiagnosticReadOnly("live", async () => {
      const result = await pool.query("SELECT 1");
      expect(result.rows).toEqual([{ value: 1 }]);
      expect(query).toHaveBeenCalledWith("SELECT 1");
      expect(() => pool.query("INSERT INTO predictions VALUES (1)")).toThrow(/Read-only diagnostic refused/);
      expect(() => pool.query("SELECT pg_advisory_lock(1)")).toThrow(/Read-only diagnostic refused/);
      expect(() => pool.query("SELECT nextval('predictions_id_seq')")).toThrow(/Read-only diagnostic refused/);
      expect(query).toHaveBeenCalledTimes(1);
    }, { databaseClient: client });
  });

  it("executes Drizzle reads on the same client and blocks raw mutations", async () => {
    const calls: unknown[] = [];
    const client = {
      query: vi.fn(async (query: unknown) => {
        calls.push(query);
        return { rows: [], rowCount: 0, command: "SELECT", oid: 0, fields: [] };
      }),
    } as unknown as PoolClient;
    await runDiagnosticReadOnly("live", async () => {
      const rows = await db.select({ id: predictions.id }).from(predictions).limit(1);
      expect(rows).toEqual([]);
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({ text: expect.stringMatching(/^select /i) });
      expect(() => db.execute(sql`INSERT INTO predictions VALUES (1)`)).toThrow(/read-only diagnostic refused/i);
      expect(calls).toHaveLength(1);
      for (const lockingQuery of [
        "SELECT * FROM predictions FOR UPDATE",
        "SELECT * FROM predictions FOR NO KEY UPDATE",
        "SELECT * FROM predictions FOR KEY SHARE",
        "SELECT * FROM predictions FOR SHARE",
        "SELECT * INTO temporary_predictions FROM predictions",
      ]) {
        expect(() => db.execute(sql.raw(lockingQuery))).toThrow(/read-only diagnostic refused/i);
      }
      expect(calls).toHaveLength(1);
    }, { databaseClient: client });
  });

  it("retains timeout evidence while marking late background work settled", async () => {
    let finish!: () => void;
    const work = new Promise<void>((resolve) => { finish = resolve; });

    await runDiagnosticReadOnly("live", async () => {
      recordDiagnosticBackgroundObservation({ label: "test-provider", reason: "timeout" }, work);
      expect(countPendingDiagnosticBackgroundWork()).toBe(1);

      finish();
      await expect(waitForDiagnosticBackgroundWork(100)).resolves.toBe(true);
      expect(countPendingDiagnosticBackgroundWork()).toBe(0);
      expect(diagnosticObservations()).toContainEqual(expect.objectContaining({
        kind: "diagnostic.background",
        data: expect.objectContaining({ label: "test-provider", status: "settled" }),
      }));
    });
  });

  it("keeps non-settling work pending and fails the bounded drain", async () => {
    let finish!: () => void;
    const work = new Promise<void>((resolve) => { finish = resolve; });

    await runDiagnosticReadOnly("live", async () => {
      recordDiagnosticBackgroundObservation({ label: "stalled-provider" }, work);
      await expect(waitForDiagnosticBackgroundWork(10)).resolves.toBe(false);
      expect(countPendingDiagnosticBackgroundWork()).toBe(1);

      // Clean up the test promise without changing the assertions above.
      finish();
      await expect(waitForDiagnosticBackgroundWork(100)).resolves.toBe(true);
    });
  });

  it("parses only the two explicit diagnostic modes", () => {
    const request = (value: string) => new Request(`http://localhost/api/match?diagnostic=${value}`);
    expect(diagnosticModeFromRequest(request("frozen"))).toBe("frozen");
    expect(diagnosticModeFromRequest(request("LIVE"))).toBe("live");
    expect(diagnosticModeFromRequest(request("all"))).toBe("invalid");
    expect(diagnosticModeFromRequest(new Request("http://localhost/api/match"))).toBeNull();
  });
});
