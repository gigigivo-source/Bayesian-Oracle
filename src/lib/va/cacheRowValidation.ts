function objectValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validDate(value: unknown): boolean {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/**
 * Structural validation for rows stored in league_odds_cache.response_json.
 * Totals rows may have a null line when the provider did not supply a point;
 * quote matching, rather than cache shape validation, handles that case.
 */
export function validCacheRow(value: unknown): boolean {
  const row = objectValue(value);
  if (!row || typeof row.fixtureHome !== "string" || !row.fixtureHome.length ||
      typeof row.fixtureAway !== "string" || !row.fixtureAway.length ||
      !validDate(row.fixtureKickoff) || typeof row.bookmaker !== "string" || !row.bookmaker.length ||
      typeof row.marketLabel !== "string" || typeof row.selection !== "string" ||
      !finite(row.odds) || row.odds <= 1) return false;
  if (row.marketLabel === "h2h") {
    return row.line === null && ["Home", "Draw", "Away"].includes(row.selection);
  }
  if (row.marketLabel === "totals") {
    return (row.line === null || finite(row.line)) && ["Over", "Under"].includes(row.selection);
  }
  if (row.marketLabel === "btts") {
    return row.line === null && ["Yes", "No"].includes(row.selection);
  }
  return false;
}

/**
 * Return the indexes of malformed entries, or null when the JSON value is not
 * an array. Keeping this next to validCacheRow makes the audit and the purger
 * use exactly the same structural contract.
 */
export function invalidCacheRowIndexes(value: unknown): number[] | null {
  if (!Array.isArray(value)) return null;
  return value.flatMap((row, index) => validCacheRow(row) ? [] : [index]);
}
