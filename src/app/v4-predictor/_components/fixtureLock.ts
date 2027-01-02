export const FIXTURE_LOCK_LEAD_MS = 60 * 60_000;

export interface FixtureLockInput {
  kickoffAt?: string | null;
  /** Optional response projection; kickoffAt remains authoritative when present. */
  cutoffAt?: string | null;
  /** Server projection, used as an additional fail-closed signal. */
  locked?: boolean;
}

/** Derive the public lock boundary from the fixture's existing kickoff. */
export function fixtureCutoffAt(kickoffAt: string | null | undefined): string | null {
  if (typeof kickoffAt !== "string" || !kickoffAt.trim()) return null;
  const kickoffMs = Date.parse(kickoffAt);
  if (!Number.isFinite(kickoffMs)) return null;
  return new Date(kickoffMs - FIXTURE_LOCK_LEAD_MS).toISOString();
}

/**
 * Older responses may not have carried kickoffAt. A valid response cutoff is a
 * compatibility fallback only; an invalid supplied kickoff never falls back.
 */
export function fixtureCutoffForInput(input: FixtureLockInput): string | null {
  if (input.kickoffAt !== undefined) return fixtureCutoffAt(input.kickoffAt);
  if (typeof input.cutoffAt === "string" && Number.isFinite(Date.parse(input.cutoffAt))) {
    return input.cutoffAt;
  }
  return null;
}

/** Event-time check: invalid or missing lock data fails closed. */
export function isFixtureLocked(input: FixtureLockInput, nowMs: number): boolean {
  const cutoffAt = fixtureCutoffForInput(input);
  const cutoffMs = cutoffAt === null ? Number.NaN : Date.parse(cutoffAt);
  return !Number.isFinite(cutoffMs) || !Number.isFinite(nowMs) || nowMs >= cutoffMs;
}

/** Render-time projection. Before hydration, retain the server's lock signal. */
export function fixtureLockState(
  input: FixtureLockInput,
  nowMs: number | null,
): { cutoffAt: string | null; locked: boolean } {
  const cutoffAt = fixtureCutoffForInput(input);
  const cutoffMs = cutoffAt === null ? Number.NaN : Date.parse(cutoffAt);
  const locked = input.locked === true || !Number.isFinite(cutoffMs) ||
    (nowMs !== null && (!Number.isFinite(nowMs) || nowMs >= cutoffMs));
  return { cutoffAt, locked };
}
