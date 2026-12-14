DROP INDEX "performance_log_event_mode_idx";--> statement-breakpoint
ALTER TABLE "performance_log" ADD COLUMN "is_pre_match" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "performance_log_unverified_event_mode_idx" ON "performance_log" USING btree ("event_id","ranking_mode") WHERE feature IS NULL AND is_pre_match = false;--> statement-breakpoint
CREATE INDEX "performance_log_prematch_date_idx" ON "performance_log" USING btree ("match_date") WHERE feature IS NULL AND is_pre_match = true;--> statement-breakpoint
CREATE UNIQUE INDEX "performance_log_event_mode_idx" ON "performance_log" USING btree ("event_id","ranking_mode") WHERE feature IS NULL AND is_pre_match = true;