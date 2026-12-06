/**
 * Format a stat value without allowing absent or malformed API data to crash UI
 * rendering. Numeric strings are accepted for legacy/provider payloads; missing,
 * blank, non-numeric, and non-finite values use the supplied placeholder.
 */
export function formatStat(
  value: unknown,
  decimals = 2,
  placeholder = "N/A",
): string {
  if (
    value === null ||
    value === undefined ||
    (typeof value === "string" && value.trim() === "") ||
    (typeof value !== "number" && typeof value !== "string")
  ) {
    return placeholder;
  }

  const numericValue = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(numericValue)) return placeholder;

  const precision = Number.isInteger(decimals) && decimals >= 0 && decimals <= 100
    ? decimals
    : 2;
  return numericValue.toFixed(precision);
}
