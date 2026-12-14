ALTER TABLE "saved_slips" ADD COLUMN "is_pre_match" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "saved_slips" ADD COLUMN "tracking_key" text;--> statement-breakpoint
ALTER TABLE "value_bet_log" ADD COLUMN "is_pre_match" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "saved_slips_tracking_key_uidx" ON "saved_slips" USING btree ("tracking_key") WHERE tracking_key IS NOT NULL;--> statement-breakpoint
CREATE INDEX "saved_slips_prematch_mode_created_idx" ON "saved_slips" USING btree ("ranking_mode","created_at") WHERE is_pre_match = true;--> statement-breakpoint
CREATE UNIQUE INDEX "value_bet_log_prematch_event_market_mode_uidx" ON "value_bet_log" USING btree ("event_id","market_name","selection","ranking_mode") WHERE is_pre_match = true;--> statement-breakpoint
CREATE INDEX "value_bet_log_prematch_date_idx" ON "value_bet_log" USING btree ("match_date") WHERE is_pre_match = true;