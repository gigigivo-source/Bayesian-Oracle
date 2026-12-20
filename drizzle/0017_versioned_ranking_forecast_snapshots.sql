ALTER TABLE "ranking_forecast_snapshots" ADD COLUMN "data_completeness_score" integer NOT NULL DEFAULT 0;--> statement-breakpoint
UPDATE "ranking_forecast_snapshots" SET "data_completeness_score" = COALESCE(("forecast_payload" -> 'prediction' -> 'match' ->> 'dataCompletenessScore')::integer, 0);--> statement-breakpoint
ALTER TABLE "ranking_forecast_snapshots" ALTER COLUMN "data_completeness_score" DROP DEFAULT;--> statement-breakpoint
DROP INDEX "ranking_forecast_snapshots_event_mode_uidx";--> statement-breakpoint
CREATE INDEX "ranking_forecast_snapshots_event_idx" ON "ranking_forecast_snapshots" USING btree ("event_id");
