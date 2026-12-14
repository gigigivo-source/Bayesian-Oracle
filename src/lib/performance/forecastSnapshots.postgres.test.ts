import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";

const databaseUrl = process.env.TEST_DATABASE_URL;
const dbSuite = describe.skipIf(!databaseUrl);

// Opt-in PostgreSQL coverage. Set TEST_DATABASE_URL to a database with the
// repository migrations applied; every test runs inside a transaction and rolls back.
dbSuite("ranking forecast snapshot PostgreSQL constraints", () => {
  let client: Client;

  beforeAll(async () => {
    client = new Client({ connectionString: databaseUrl });
    await client.connect();
  });

  afterAll(async () => {
    await client?.end();
  });

  async function insertSnapshot(eventId: string, mode: "A" | "B" | "C" | "D") {
    const kickoffAt = new Date(Date.now() + 60 * 60_000);
    const capturedAt = new Date();
    const payload = { top10Detail: [{ name: "Total Goals O/U 2.5", selection: "Over 2.5", hitRate: 0.8 }] };
    const result = await client.query(
      `INSERT INTO ranking_forecast_snapshots
        (event_id, ranking_mode, kickoff_at, captured_at, model_version, forecast_payload, input_provenance, snapshot_hash)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8)
       ON CONFLICT (event_id, ranking_mode) DO NOTHING
       RETURNING id, snapshot_hash, forecast_payload`,
      [eventId, mode, kickoffAt, capturedAt, "postgres-test-v1", JSON.stringify(payload), JSON.stringify({ sources: ["test"] }), `${mode}-${eventId}`],
    );
    return { result, kickoffAt, capturedAt, payload };
  }

  it("keeps A/B/C/D snapshots distinct and duplicate inserts idempotent", async () => {
    await client.query("BEGIN");
    try {
      const eventId = `forecast-test-${randomUUID()}`;
      const ids: number[] = [];
      for (const mode of ["A", "B", "C", "D"] as const) {
        const first = await insertSnapshot(eventId, mode);
        const replay = await insertSnapshot(eventId, mode);
        expect(first.result.rows).toHaveLength(1);
        expect(replay.result.rows).toHaveLength(0);
        ids.push(first.result.rows[0].id as number);
      }
      expect(new Set(ids).size).toBe(4);
      const count = await client.query(
        "SELECT count(*)::int AS count FROM ranking_forecast_snapshots WHERE event_id = $1",
        [eventId],
      );
      expect(count.rows[0].count).toBe(4);
    } finally {
      await client.query("ROLLBACK");
    }
  });

  it("rejects both UPDATE and DELETE at the database boundary", async () => {
    await client.query("BEGIN");
    try {
      const eventId = `immutable-test-${randomUUID()}`;
      const inserted = await insertSnapshot(eventId, "A");
      const id = inserted.result.rows[0].id as number;

      await client.query("SAVEPOINT before_snapshot_update");
      await expect(client.query(
        "UPDATE ranking_forecast_snapshots SET model_version = 'tampered' WHERE id = $1",
        [id],
      )).rejects.toThrow(/immutable/i);
      await client.query("ROLLBACK TO SAVEPOINT before_snapshot_update");

      await client.query("SAVEPOINT before_snapshot_delete");
      await expect(client.query("DELETE FROM ranking_forecast_snapshots WHERE id = $1", [id]))
        .rejects.toThrow(/immutable/i);
      await client.query("ROLLBACK TO SAVEPOINT before_snapshot_delete");
    } finally {
      await client.query("ROLLBACK");
    }
  });

  it("allows settlement projection updates without changing the snapshot or hash", async () => {
    await client.query("BEGIN");
    try {
      const eventId = `settlement-projection-test-${randomUUID()}`;
      const inserted = await insertSnapshot(eventId, "B");
      const snapshotId = inserted.result.rows[0].id as number;
      const before = await client.query(
        "SELECT snapshot_hash, forecast_payload FROM ranking_forecast_snapshots WHERE id = $1",
        [snapshotId],
      );

      await client.query(
        `INSERT INTO performance_log
          (event_id, match_label, home_team, away_team, league, match_date,
           home_score, away_score, actual_result_status, total_picks, hits, misses, pending,
           accuracy, top10_detail, ranking_mode, is_pre_match, forecast_snapshot_id)
         VALUES ($1, 'Home vs Away', 'Home', 'Away', 'Test League', '2026-12-12',
           NULL, NULL, 'pending', 1, 0, 0, 1, 0,
           '[{"name":"Total Goals O/U 2.5","selection":"Over 2.5","hitRate":0.8,"outcome":"PENDING"}]'::jsonb,
           'B', true, $2)`,
        [eventId, snapshotId],
      );
      await client.query(
        `UPDATE performance_log SET
          home_score = 0,
          away_score = 0,
          actual_result_status = 'verified',
          actual_result_source = 'test-provider',
          actual_result_verified_at = now(),
          top10_detail = '[{"name":"Total Goals O/U 2.5","selection":"Over 2.5","hitRate":0.8,"outcome":"HIT"}]'::jsonb,
          hits = 1,
          pending = 0,
          accuracy = 1
         WHERE forecast_snapshot_id = $1`,
        [snapshotId],
      );

      const after = await client.query(
        "SELECT snapshot_hash, forecast_payload FROM ranking_forecast_snapshots WHERE id = $1",
        [snapshotId],
      );
      const projection = await client.query(
        "SELECT actual_result_status, home_score, away_score FROM performance_log WHERE forecast_snapshot_id = $1",
        [snapshotId],
      );
      expect(after.rows[0]).toEqual(before.rows[0]);
      expect(projection.rows[0]).toMatchObject({ actual_result_status: "verified", home_score: 0, away_score: 0 });
    } finally {
      await client.query("ROLLBACK");
    }
  });
});
