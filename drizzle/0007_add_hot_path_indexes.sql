-- ĞIGI GIVØ — Read-path indexes for the three hot dashboard tables.
--
-- WHY THIS FILE EXISTS
-- A full-app audit found only 6 indexes across 23 tables, and none of them on
-- the columns the dashboards actually filter on. `performance_log` is the
-- largest table in the app (one row per fixture per ranking mode, plus one per
-- feature pick) and every dashboard load was a sequential scan.
--
-- WHAT WAS MEASURED, NOT GUESSED
-- Each index below maps to a concrete query found in the route handlers:
--
--   performance_log.match_date
--     /api/performance/leagues   gte(matchDate, sinceDay).limit(20000)
--     /api/performance/modes     gte(matchDate, window.from).limit(30000)
--     /api/first-5-minutes/results  range predicate + ORDER BY matchDate DESC
--     `match_date` is TEXT holding 'YYYY-MM-DD'; ISO day strings sort
--     chronologically, so one btree serves both the range filter and the sort.
--
--   performance_log.outcome
--     /api/cron/settle           outcome = 'pending' (every sweep)
--     /api/cron/settle           count() WHERE outcome = 'pending' (health)
--     The pre-existing (feature, outcome) index cannot serve these: `feature`
--     is unconstrained, so the index cannot be used as a leading-column scan.
--
--   performance_log.event_id
--     /api/backfill/performance  eq(eventId, fx.id)
--     /api/cron, /api/cron/settle, /api/performance/save  lookup before insert
--     The unique performance_log_event_mode_idx does lead with event_id, but
--     it is PARTIAL (WHERE feature IS NULL), so it cannot serve feature rows.
--
--   performance_log.league_slug
--     /api/cron/settle  competition-name backfill: eq(league_slug) AND
--                       competition_name IS NULL, on every settlement pass.
--
--   daily_picks.status / pick_date / event_id
--     /api/cron          settle sweep WHERE status = 'pending'
--     /api/cron/settle   count() WHERE status = 'pending'
--     /api/daily-picks   eq(pick_date, day) AND eq(event_id, ...)
--
--   value_bet_log.match_date / outcome / league_slug / event_id
--     Same three patterns as above, applied to the value-bet ledger.
--
-- These are all single-column btrees on low-cardinality-ish columns
-- (`status`, `outcome`). Postgres will ignore them when a sequential scan is
-- genuinely cheaper, so the cost of a redundant one is disk, not latency.
--
-- ROLLBACK: additive only. To undo, DROP the eleven indexes below; no table,
-- column, row, or constraint is touched.
--
-- `IF NOT EXISTS` is used throughout because databases bootstrapped out of band
-- (psql -f drizzle/00*.sql, the documented workflow in 0006) may already carry
-- some of these objects, and re-running must never fail.
--
-- NOTE: there is no `drizzle-kit migrate` script and nothing in the app applies
-- migrations automatically. This file must be run against the database by hand.

CREATE INDEX IF NOT EXISTS "daily_picks_status_idx" ON "daily_picks" USING btree ("status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "daily_picks_pick_date_idx" ON "daily_picks" USING btree ("pick_date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "daily_picks_event_id_idx" ON "daily_picks" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "performance_log_match_date_idx" ON "performance_log" USING btree ("match_date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "performance_log_outcome_idx" ON "performance_log" USING btree ("outcome");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "performance_log_event_id_idx" ON "performance_log" USING btree ("event_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "performance_log_league_slug_idx" ON "performance_log" USING btree ("league_slug");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "value_bet_log_match_date_idx" ON "value_bet_log" USING btree ("match_date");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "value_bet_log_outcome_idx" ON "value_bet_log" USING btree ("outcome");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "value_bet_log_league_slug_idx" ON "value_bet_log" USING btree ("league_slug");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "value_bet_log_event_id_idx" ON "value_bet_log" USING btree ("event_id");