ALTER TABLE "ranking_forecast_snapshots" DROP CONSTRAINT "ranking_forecast_snapshots_mode_check";--> statement-breakpoint
ALTER TABLE "ranking_forecast_snapshots" ADD CONSTRAINT "ranking_forecast_snapshots_mode_check" CHECK ("ranking_mode" IN ('A', 'B', 'C', 'D', 'E'));--> statement-breakpoint
ALTER TABLE "predictions" DROP CONSTRAINT "predictions_ranking_mode_check";--> statement-breakpoint
ALTER TABLE "predictions" ADD CONSTRAINT "predictions_ranking_mode_check" CHECK ("ranking_mode" IS NULL OR "ranking_mode" IN ('A', 'B', 'C', 'D', 'E'));
