-- Idempotently repair the provenance columns/indexes introduced by migration 0009.
-- Existing saved_slips remain unverified: tracking_key is added nullable and is
-- deliberately never backfilled. The false prematch default is conservative.
ALTER TABLE public.saved_slips
  ADD COLUMN IF NOT EXISTS "is_pre_match" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE public.saved_slips
  ADD COLUMN IF NOT EXISTS "tracking_key" text;--> statement-breakpoint
ALTER TABLE public.value_bet_log
  ADD COLUMN IF NOT EXISTS "is_pre_match" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "saved_slips_tracking_key_uidx"
  ON public.saved_slips USING btree ("tracking_key")
  WHERE tracking_key IS NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "saved_slips_prematch_mode_created_idx"
  ON public.saved_slips USING btree ("ranking_mode", "created_at")
  WHERE is_pre_match = true;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "value_bet_log_prematch_event_market_mode_uidx"
  ON public.value_bet_log USING btree ("event_id", "market_name", "selection", "ranking_mode")
  WHERE is_pre_match = true;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "value_bet_log_prematch_date_idx"
  ON public.value_bet_log USING btree ("match_date")
  WHERE is_pre_match = true;
