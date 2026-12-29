CREATE TABLE "v8_causal_snapshots" (
  "id" serial PRIMARY KEY NOT NULL,
  "snapshot_key" text NOT NULL,
  "season" text NOT NULL,
  "matchweek" integer NOT NULL,
  "league_slug" text NOT NULL,
  "generated_at" timestamp with time zone NOT NULL,
  "earliest_kickoff_at" timestamp with time zone NOT NULL,
  "cutoff_at" timestamp with time zone NOT NULL,
  "payload" jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "v8_causal_snapshots_cutoff_check" CHECK ("generated_at" < "cutoff_at"),
  CONSTRAINT "v8_causal_snapshots_lock_check" CHECK ("cutoff_at" = "earliest_kickoff_at" - interval '1 hour')
);
--> statement-breakpoint
CREATE UNIQUE INDEX "v8_causal_snapshots_key_generated_uidx" ON "v8_causal_snapshots" USING btree ("snapshot_key", "generated_at");
--> statement-breakpoint
CREATE INDEX "v8_causal_snapshots_key_idx" ON "v8_causal_snapshots" USING btree ("snapshot_key", "generated_at");
--> statement-breakpoint
CREATE FUNCTION reject_v8_causal_snapshot_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'v8_causal_snapshots rows are immutable';
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "v8_causal_snapshots_immutable_trg"
  BEFORE UPDATE OR DELETE ON "v8_causal_snapshots"
  FOR EACH ROW EXECUTE FUNCTION reject_v8_causal_snapshot_mutation();
