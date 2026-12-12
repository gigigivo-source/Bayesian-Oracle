// Offline, fixture-only parser for football-data.co.uk-format CSV files.
//
// This module deliberately performs no network requests and never reads odds
// columns. The publisher's terms restrict automated downloads and limit use to
// private/personal betting or academic research; production routes use ESPN's
// scoreboard/OpenFootball fallback instead. Historical source files are handled
// separately by the explicitly invoked local archive tools.

import { parseCsv } from "./data/sources/githubDatasets";

/** One fixture identity from a local football-data.co.uk-format CSV. */
export interface FixtureRow {
  division: string;
  /** ISO date (`YYYY-MM-DD`), parsed from `DD/MM/YYYY`. */
  date: string;
  homeTeam: string;
  awayTeam: string;
}

/** `27/11/2026` → `2026-11-27`. Returns null for anything else. */
export function parseFixtureDate(raw: string | undefined): string | null {
  if (!raw) return null;
  const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(raw.trim());
  if (!match) return null;
  const [, day, month, year] = match;
  return `${year}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
}

/**
 * Parse fixture identity only, keeping the requested division. Bookmaker and
 * aggregate-price columns are intentionally ignored even when present.
 */
export function parseFixturesCsv(csvText: string, division: string): FixtureRow[] {
  const rows = parseCsv(csvText);
  if (rows.length < 2) return [];

  const header = rows[0].map((cell) => cell.replace(/^\uFEFF/, "").trim());
  const index = (name: string): number => header.indexOf(name);
  const iDiv = index("Div");
  const iDate = index("Date");
  const iHome = index("HomeTeam");
  const iAway = index("AwayTeam");
  if ([iDiv, iDate, iHome, iAway].some((position) => position < 0)) return [];

  const fixtures: FixtureRow[] = [];
  for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    const rowDivision = (row[iDiv] ?? "").trim();
    if (rowDivision !== division) continue;

    const date = parseFixtureDate(row[iDate]);
    const homeTeam = (row[iHome] ?? "").trim();
    const awayTeam = (row[iAway] ?? "").trim();
    if (!date || !homeTeam || !awayTeam) continue;
    fixtures.push({ division: rowDivision, date, homeTeam, awayTeam });
  }
  return fixtures;
}
