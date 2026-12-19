-- Reconcile legacy duplicates before enforcing database-level pick identity.
--
-- Daily-pick identity is event_id (not pick_date + event_id): both the web
-- route and the cron record the same real fixture, and the cron has always
-- treated an event as globally idempotent. Keep the most complete daily row
-- (settled first, then more resolved picks, then the oldest stable snapshot).
-- Re-home at most one existing daily_pick_performance row per event to the
-- keeper so removing duplicate daily rows does not leave a dangling reference.

WITH ranked_daily AS (
  SELECT
    pick.id,
    pick.event_id,
    ROW_NUMBER() OVER (
      PARTITION BY pick.event_id
      ORDER BY
        CASE WHEN pick.status = 'settled' THEN 0 ELSE 1 END,
        (pick.hits + pick.misses) DESC,
        pick.created_at ASC,
        pick.id ASC
    ) AS row_number,
    FIRST_VALUE(pick.id) OVER (
      PARTITION BY pick.event_id
      ORDER BY
        CASE WHEN pick.status = 'settled' THEN 0 ELSE 1 END,
        (pick.hits + pick.misses) DESC,
        pick.created_at ASC,
        pick.id ASC
    ) AS keeper_id
  FROM daily_picks AS pick
  WHERE pick.event_id IS NOT NULL
), ranked_performance AS (
  SELECT
    performance.id,
    ranked.event_id,
    ranked.keeper_id,
    ROW_NUMBER() OVER (
      PARTITION BY ranked.event_id
      ORDER BY
        CASE WHEN performance.daily_pick_id = ranked.keeper_id THEN 0 ELSE 1 END,
        performance.settled_at DESC,
        performance.id ASC
    ) AS row_number
  FROM daily_pick_performance AS performance
  JOIN ranked_daily AS ranked ON ranked.id = performance.daily_pick_id
)
DELETE FROM daily_pick_performance AS performance
USING ranked_performance AS ranked
WHERE performance.id = ranked.id
  AND ranked.row_number > 1;--> statement-breakpoint

WITH ranked_daily AS (
  SELECT
    pick.id,
    pick.event_id,
    ROW_NUMBER() OVER (
      PARTITION BY pick.event_id
      ORDER BY
        CASE WHEN pick.status = 'settled' THEN 0 ELSE 1 END,
        (pick.hits + pick.misses) DESC,
        pick.created_at ASC,
        pick.id ASC
    ) AS row_number,
    FIRST_VALUE(pick.id) OVER (
      PARTITION BY pick.event_id
      ORDER BY
        CASE WHEN pick.status = 'settled' THEN 0 ELSE 1 END,
        (pick.hits + pick.misses) DESC,
        pick.created_at ASC,
        pick.id ASC
    ) AS keeper_id
  FROM daily_picks AS pick
  WHERE pick.event_id IS NOT NULL
), ranked_performance AS (
  SELECT
    performance.id,
    ranked.keeper_id,
    ROW_NUMBER() OVER (
      PARTITION BY ranked.event_id
      ORDER BY
        CASE WHEN performance.daily_pick_id = ranked.keeper_id THEN 0 ELSE 1 END,
        performance.settled_at DESC,
        performance.id ASC
    ) AS row_number
  FROM daily_pick_performance AS performance
  JOIN ranked_daily AS ranked ON ranked.id = performance.daily_pick_id
)
UPDATE daily_pick_performance AS performance
SET daily_pick_id = ranked.keeper_id
FROM ranked_performance AS ranked
WHERE performance.id = ranked.id
  AND ranked.row_number = 1
  AND performance.daily_pick_id <> ranked.keeper_id;--> statement-breakpoint

WITH ranked_daily AS (
  SELECT
    pick.id,
    ROW_NUMBER() OVER (
      PARTITION BY pick.event_id
      ORDER BY
        CASE WHEN pick.status = 'settled' THEN 0 ELSE 1 END,
        (pick.hits + pick.misses) DESC,
        pick.created_at ASC,
        pick.id ASC
    ) AS row_number
  FROM daily_picks AS pick
  WHERE pick.event_id IS NOT NULL
)
DELETE FROM daily_picks AS pick
USING ranked_daily AS ranked
WHERE pick.id = ranked.id
  AND ranked.row_number > 1;--> statement-breakpoint

-- A feature pick is the exact selected outcome for one feature market on one
-- fixture. Keep a settled/verified record in preference to a pending duplicate.
WITH ranked_feature_picks AS (
  SELECT
    id,
    ROW_NUMBER() OVER (
      PARTITION BY event_id, feature, market, selection
      ORDER BY
        CASE WHEN outcome IS NOT NULL AND outcome <> 'pending' THEN 0 ELSE 1 END,
        CASE WHEN actual_result_status = 'verified' THEN 0 ELSE 1 END,
        created_at ASC,
        id ASC
    ) AS row_number
  FROM performance_log
  WHERE feature IS NOT NULL
    AND market IS NOT NULL
    AND selection IS NOT NULL
)
DELETE FROM performance_log AS pick
USING ranked_feature_picks AS ranked
WHERE pick.id = ranked.id
  AND ranked.row_number > 1;--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "daily_picks_event_id_uidx"
  ON "daily_picks" USING btree ("event_id")
  WHERE "event_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "performance_log_feature_pick_uidx"
  ON "performance_log" USING btree ("event_id", "feature", "market", "selection")
  WHERE "feature" IS NOT NULL AND "market" IS NOT NULL AND "selection" IS NOT NULL;
