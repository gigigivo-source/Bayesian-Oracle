import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Client } from "pg";

const databaseUrl = process.env.TEST_DATABASE_URL;
const dbSuite = describe.skipIf(!databaseUrl);

// Opt-in PostgreSQL coverage. Each run creates an isolated scratch schema,
// builds the pre-migration tables needed by migration 0011, applies that
// migration plus the Rank E constraint extension, and drops the schema afterward.
// No application tables are changed.
dbSuite("ranking forecast snapshot PostgreSQL constraints", () => {
  let client: Client;
  let schemaName: string | null = null;

  beforeAll(async () => {
    client = new Client({ connectionString: databaseUrl, connectionTimeoutMillis: 15_000 });
    await client.connect();

    schemaName = `forecast_snapshot_test_${randomUUID().replaceAll("-", "")}`;
    await client.query(`CREATE SCHEMA "${schemaName}"`);
    await client.query(`SET search_path TO "${schemaName}"`);

    // These represent the relevant tables immediately before migration 0011.
    // The migration below adds the snapshot references and immutable table.
    await client.query(`
      CREATE TABLE performance_log (
        event_id text NOT NULL,
        match_label text NOT NULL,
        home_team text NOT NULL,
        away_team text NOT NULL,
        league text NOT NULL,
        match_date date NOT NULL,
        home_score integer,
        away_score integer,
        actual_result_status text NOT NULL,
        actual_result_source text,
        actual_result_verified_at timestamptz,
        total_picks integer NOT NULL,
        hits integer NOT NULL,
        misses integer NOT NULL,
        pending integer NOT NULL,
        accuracy double precision NOT NULL,
        top10_detail jsonb NOT NULL,
        ranking_mode text NOT NULL,
        is_pre_match boolean NOT NULL
      )
    `);
    await client.query("CREATE TABLE predictions (id serial PRIMARY KEY)");

    for (const migrationName of [
      "0011_immutable_ranking_forecast_snapshots.sql",
      "0016_rank_e_performance_support.sql",
      "0017_versioned_ranking_forecast_snapshots.sql",
    ]) {
      const migration = readFileSync(
        new URL(`../../../drizzle/${migrationName}`, import.meta.url),
        "utf8",
      );
      for (const statement of migration.split("--> statement-breakpoint")) {
        const sql = statement.trim();
        if (sql) await client.query(sql);
      }
    }
  }, 30_000);

  afterAll(async () => {
    try {
      if (schemaName) await client?.query(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`);
    } finally {
      await client?.end();
    }
  }, 30_000);

  async function insertSnapshot(
    eventId: string,
    mode: "A" | "B" | "C" | "D" | "E",
    dataCompletenessScore = 84,
  ) {
    const kickoffAt = new Date(Date.now() + 60 * 60_000);
    const capturedAt = new Date();
    const payload = { top10Detail: [{ name: "Total Goals O/U 2.5", selection: "Over 2.5", hitRate: 0.8 }] };
    const result = await client.query(
      `INSERT INTO ranking_forecast_snapshots
        (event_id, ranking_mode, kickoff_at, captured_at, model_version, forecast_payload, input_provenance, snapshot_hash, data_completeness_score)
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9)
       RETURNING id, snapshot_hash, forecast_payload`,
      [eventId, mode, kickoffAt, capturedAt, "postgres-test-v1", JSON.stringify(payload), JSON.stringify({ sources: ["test"] }), `${mode}-${eventId}`, dataCompletenessScore],
    );
    return { result, kickoffAt, capturedAt, payload };
  }

  it("keeps A–E snapshot versions distinct and coexisting (append-only), and permits Rank E prediction rows", async () => {
    await client.query("BEGIN");
    try {
      const eventId = `forecast-test-${randomUUID()}`;
      const ids: number[] = [];
      for (const mode of ["A", "B", "C", "D", "E"] as const) {
        const first = await insertSnapshot(eventId, mode);
        expect(first.result.rows).toHaveLength(1);
        ids.push(first.result.rows[0].id as number);
      }
      expect(new Set(ids).size).toBe(5);
      const count = await client.query(
        "SELECT count(*)::int AS count FROM ranking_forecast_snapshots WHERE event_id = $1",
        [eventId],
      );
      expect(count.rows[0].count).toBe(5);

      // Append-only versioning: a strictly better second version for the same
      // (event, mode) coexists with the first — the old (event_id, ranking_mode)
      // unique index is gone and nothing is ever overwritten. The application's
      // strictly-higher gate + advisory lock decide what may append.
      const appended = await insertSnapshot(eventId, "B", 95);
      expect(appended.result.rows).toHaveLength(1);
      const modeCount = await client.query(
        "SELECT count(*)::int AS count FROM ranking_forecast_snapshots WHERE event_id = $1 AND ranking_mode = 'B'",
        [eventId],
      );
      expect(modeCount.rows[0].count).toBe(2);

      const prediction = await client.query(
        "INSERT INTO predictions (ranking_mode) VALUES ('E') RETURNING ranking_mode",
      );
      expect(prediction.rows[0].ranking_mode).toBe("E");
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
