-- Read-only inspection for the Termux/Neon cleanup. Run with psql, not through
-- the V8 audit. This file contains no INSERT, UPDATE, DELETE, DDL, lock, or
-- cache-priming statement. It is rolled back even when the inspection finishes.
BEGIN READ ONLY;

SELECT current_database() AS database_name, current_user AS database_user;

-- Show both the trigger and its function. A missing trigger is a real finding;
-- this preview does not attempt to repair it.
SELECT tg.tgname AS trigger_name, tg.tgenabled AS trigger_enabled,
       p.proname AS function_name, pg_get_triggerdef(tg.oid) AS definition
  FROM pg_trigger tg
  JOIN pg_class c ON c.oid = tg.tgrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
  JOIN pg_proc p ON p.oid = tg.tgfoid
 WHERE n.nspname = 'public'
   AND c.relname = 'v8_causal_snapshots'
   AND NOT tg.tgisinternal
 ORDER BY tg.tgname;

SELECT p.proname AS function_name, pg_get_functiondef(p.oid) AS definition
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public'
   AND p.proname = 'reject_v8_causal_snapshot_mutation';

SELECT con.conname AS constraint_name, pg_get_constraintdef(con.oid) AS definition
  FROM pg_constraint con
  JOIN pg_class c ON c.oid = con.conrelid
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public' AND c.relname = 'v8_causal_snapshots'
 ORDER BY con.conname;

-- Inspect optional schema columns without assuming that 0020 has been applied.
SELECT table_name, column_name, data_type
  FROM information_schema.columns
 WHERE table_schema = 'public'
   AND table_name IN ('v8_causal_snapshots', 'league_odds_cache', 'performance_log')
 ORDER BY table_name, ordinal_position;

-- The TypeScript purger performs the authoritative nested-row validation.
-- These queries only expose cache metadata and JSON shape; they do not prime it.
SELECT league_slug, sport_key,
       jsonb_typeof(response_json) AS response_json_type,
       CASE WHEN jsonb_typeof(response_json) = 'array'
            THEN jsonb_array_length(response_json) END AS response_rows,
       fetched_at, expires_at,
       CASE WHEN expires_at <= now() THEN 'expired' ELSE 'not-expired' END AS expiry_state
  FROM public.league_odds_cache
 WHERE league_slug IN ('esp.1', 'fra.1', 'ger.1', 'ita.1')
 ORDER BY league_slug, sport_key;

-- Snapshot inventory only. In particular, do not generate MW20 or alter the
-- historical snapshots 1-5. The full audit checks quote_provenance when present.
SELECT season, matchweek, league_slug, count(*) AS rows,
       min(generated_at) AS first_generated_at, max(generated_at) AS last_generated_at
  FROM public.v8_causal_snapshots
 GROUP BY season, matchweek, league_slug
 ORDER BY season, matchweek, league_slug;

-- These are diagnostics only. A nonzero count remains a genuine audit failure.
SELECT count(*) AS forecast_violations
  FROM public.ranking_forecast_snapshots
 WHERE captured_at >= kickoff_at OR ranking_mode NOT IN ('A','B','C','D','E');

SELECT count(*) AS performance_violations
  FROM public.performance_log
 WHERE total_picks < 0 OR hits < 0 OR misses < 0 OR pending < 0
    OR hits + misses + pending <> total_picks
    OR accuracy::text IN ('NaN', 'Infinity', '-Infinity') OR accuracy < 0 OR accuracy > 1
    OR actual_result_status NOT IN ('pending', 'verified', 'unavailable', 'unverified')
    OR (actual_result_status = 'verified' AND
        (home_score IS NULL OR away_score IS NULL OR home_score < 0 OR away_score < 0
         OR actual_result_source IS NULL OR actual_result_verified_at IS NULL))
    OR (actual_result_status = 'pending' AND (home_score IS NOT NULL OR away_score IS NOT NULL));

ROLLBACK;
