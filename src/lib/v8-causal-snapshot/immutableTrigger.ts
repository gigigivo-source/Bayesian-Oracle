/**
 * Inspect the event clause returned by pg_get_triggerdef for an immutable
 * snapshot trigger. PostgreSQL does not guarantee the order of events in the
 * rendered definition, so UPDATE OR DELETE and DELETE OR UPDATE are equivalent.
 *
 * Column-limited UPDATE OF ... triggers and conditional triggers are rejected:
 * they do not prove that every UPDATE or DELETE is rejected.
 */
export function hasImmutableMutationCoverage(definition: string): boolean {
  const normalized = definition.replace(/\s+/g, " ").trim();
  if (!normalized || /\bWHEN\s*\(/i.test(normalized)) return false;

  const eventClause = normalized.match(/\bBEFORE\s+(.+?)\s+ON\s+/i)?.[1];
  if (!eventClause) return false;
  const events = eventClause.split(/\s+OR\s+/i).map((event) => event.trim().toUpperCase());
  return events.includes("UPDATE") && events.includes("DELETE");
}
