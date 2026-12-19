import { pool } from "./index";

export interface MissingDatabaseColumn {
  table_name: string;
  column_name: string;
}

// Readiness contract for the ranking-mode and immutable-snapshot migrations.
// Keep this list aligned with drizzle/0001_add_ranking_mode.sql,
// drizzle/0011_immutable_ranking_forecast_snapshots.sql, and schema.ts.
const REQUIRED_SCHEMA_QUERY = `
  WITH required_columns(table_name, column_name) AS (
    VALUES
      ('performance_log', 'ranking_mode'),
      ('saved_slips', 'ranking_mode'),
      ('value_bet_log', 'ranking_mode'),
      ('predictions', 'ranking_mode'),
      ('ranking_forecast_snapshots', 'id'),
      ('ranking_forecast_snapshots', 'event_id'),
      ('ranking_forecast_snapshots', 'ranking_mode'),
      ('ranking_forecast_snapshots', 'kickoff_at'),
      ('ranking_forecast_snapshots', 'captured_at'),
      ('ranking_forecast_snapshots', 'model_version'),
      ('ranking_forecast_snapshots', 'forecast_payload'),
      ('ranking_forecast_snapshots', 'input_provenance'),
      ('ranking_forecast_snapshots', 'snapshot_hash'),
      ('performance_log', 'forecast_snapshot_id'),
      ('predictions', 'forecast_snapshot_id')
  )
  SELECT required.table_name, required.column_name
  FROM required_columns AS required
  WHERE to_regclass('public.' || quote_ident(required.table_name)) IS NULL
     OR NOT EXISTS (
       SELECT 1
       FROM information_schema.columns AS actual
       WHERE actual.table_schema = 'public'
         AND actual.table_name = required.table_name
         AND actual.column_name = required.column_name
     )
  ORDER BY required.table_name, required.column_name
`;

/**
 * Check both connectivity and the schema contract required by ranking capture.
 * Missing schema is a not-ready result, not a successful ping.
 */
export async function findMissingDatabaseColumns(): Promise<MissingDatabaseColumn[]> {
  const result = await pool.query<MissingDatabaseColumn>(REQUIRED_SCHEMA_QUERY);
  return result.rows;
}
