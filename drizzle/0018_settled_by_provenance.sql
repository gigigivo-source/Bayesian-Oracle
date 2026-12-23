ALTER TABLE "performance_log" ADD COLUMN IF NOT EXISTS "settled_by_breakdown" jsonb;--> statement-breakpoint
COMMENT ON COLUMN "performance_log"."settled_by_breakdown" IS 'Phase-2 per-row rollup of settledBy provenance labels ({source: count}) for GET /api/coverage.';
