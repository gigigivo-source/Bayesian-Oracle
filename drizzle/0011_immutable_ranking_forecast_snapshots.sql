CREATE TABLE "ranking_forecast_snapshots" (
  "id" serial PRIMARY KEY NOT NULL,
  "event_id" text NOT NULL,
  "ranking_mode" text NOT NULL,
  "kickoff_at" timestamp with time zone NOT NULL,
  "captured_at" timestamp with time zone DEFAULT now() NOT NULL,
  "model_version" text NOT NULL,
  "forecast_payload" jsonb NOT NULL,
  "input_provenance" jsonb NOT NULL,
  "snapshot_hash" text NOT NULL,
  CONSTRAINT "ranking_forecast_snapshots_mode_check" CHECK ("ranking_mode" IN ('A', 'B', 'C', 'D')),
  CONSTRAINT "ranking_forecast_snapshots_capture_before_kickoff_check" CHECK ("captured_at" < "kickoff_at")
);--> statement-breakpoint
CREATE UNIQUE INDEX "ranking_forecast_snapshots_event_mode_uidx" ON "ranking_forecast_snapshots" USING btree ("event_id", "ranking_mode");--> statement-breakpoint
CREATE INDEX "ranking_forecast_snapshots_kickoff_idx" ON "ranking_forecast_snapshots" USING btree ("kickoff_at");--> statement-breakpoint
ALTER TABLE "performance_log" ADD COLUMN "forecast_snapshot_id" integer;--> statement-breakpoint
ALTER TABLE "performance_log" ADD CONSTRAINT "performance_log_forecast_snapshot_id_ranking_forecast_snapshots_id_fk" FOREIGN KEY ("forecast_snapshot_id") REFERENCES "ranking_forecast_snapshots"("id");--> statement-breakpoint
CREATE UNIQUE INDEX "performance_log_forecast_snapshot_uidx" ON "performance_log" USING btree ("forecast_snapshot_id") WHERE forecast_snapshot_id IS NOT NULL;--> statement-breakpoint
ALTER TABLE "predictions" ADD COLUMN "ranking_mode" text;--> statement-breakpoint
ALTER TABLE "predictions" ADD COLUMN "forecast_snapshot_id" integer;--> statement-breakpoint
ALTER TABLE "predictions" ADD CONSTRAINT "predictions_ranking_mode_check" CHECK ("ranking_mode" IS NULL OR "ranking_mode" IN ('A', 'B', 'C', 'D'));--> statement-breakpoint
ALTER TABLE "predictions" ADD CONSTRAINT "predictions_forecast_snapshot_id_ranking_forecast_snapshots_id_fk" FOREIGN KEY ("forecast_snapshot_id") REFERENCES "ranking_forecast_snapshots"("id");--> statement-breakpoint
CREATE INDEX "predictions_forecast_snapshot_idx" ON "predictions" USING btree ("forecast_snapshot_id");--> statement-breakpoint
CREATE FUNCTION reject_ranking_forecast_snapshot_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'ranking_forecast_snapshots rows are immutable';
END;
$$;--> statement-breakpoint
CREATE TRIGGER "ranking_forecast_snapshots_immutable_trg"
  BEFORE UPDATE OR DELETE ON "ranking_forecast_snapshots"
  FOR EACH ROW EXECUTE FUNCTION reject_ranking_forecast_snapshot_mutation();
