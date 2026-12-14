ALTER TABLE "value_bet_log"
  ADD COLUMN "book_provider" text;
--> statement-breakpoint
COMMENT ON COLUMN "value_bet_log"."book_provider" IS
  'Named bookmaker that supplied the direct quote; legacy rows remain NULL and are not inferred.';
