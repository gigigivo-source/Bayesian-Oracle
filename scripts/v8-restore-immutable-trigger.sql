-- WARNING: This is transactional DDL, not a read-only script.
-- Review scripts/v8-neon-cleanup-preview.sql first and run during a maintenance window.
-- It replaces the trigger function and recreates the trigger atomically in one transaction.
-- This standalone repair does not modify any snapshot row, generate MW20, or alter
-- historical snapshots 1-5. It is intentionally not a Drizzle journal edit; the
-- separate 0020 provenance migration still requires its own migration review.

BEGIN;

CREATE OR REPLACE FUNCTION public.reject_v8_causal_snapshot_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'v8_causal_snapshots rows are immutable';
END;
$$;

DROP TRIGGER IF EXISTS v8_causal_snapshots_immutable_trg
  ON public.v8_causal_snapshots;

CREATE TRIGGER v8_causal_snapshots_immutable_trg
  BEFORE UPDATE OR DELETE ON public.v8_causal_snapshots
  FOR EACH ROW
  EXECUTE FUNCTION public.reject_v8_causal_snapshot_mutation();

COMMIT;
