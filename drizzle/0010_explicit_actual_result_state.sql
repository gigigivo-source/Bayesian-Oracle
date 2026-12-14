ALTER TABLE "performance_log" ALTER COLUMN "home_score" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "performance_log" ALTER COLUMN "away_score" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "performance_log" ADD COLUMN "actual_result_status" text DEFAULT 'unverified' NOT NULL;--> statement-breakpoint
ALTER TABLE "performance_log" ADD COLUMN "actual_result_source" text;--> statement-breakpoint
ALTER TABLE "performance_log" ADD COLUMN "actual_result_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "performance_log" ADD COLUMN "actual_result_reason" text;--> statement-breakpoint
ALTER TABLE "performance_log" ADD CONSTRAINT "performance_log_actual_result_status_check" CHECK ("actual_result_status" IN ('pending', 'verified', 'unavailable', 'unverified'));--> statement-breakpoint
ALTER TABLE "performance_log" ADD CONSTRAINT "performance_log_verified_score_check" CHECK ("actual_result_status" <> 'verified' OR ("home_score" IS NOT NULL AND "away_score" IS NOT NULL AND "home_score" >= 0 AND "away_score" >= 0 AND "actual_result_source" IS NOT NULL AND "actual_result_verified_at" IS NOT NULL));--> statement-breakpoint
ALTER TABLE "performance_log" ADD CONSTRAINT "performance_log_pending_score_check" CHECK ("actual_result_status" <> 'pending' OR ("home_score" IS NULL AND "away_score" IS NULL));
