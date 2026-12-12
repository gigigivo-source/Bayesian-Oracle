// Upcoming-fixture odds from football-data.co.uk — free, no API key.
//
// The backtest that validated the market overlay ran on football-data's season
// CSVs (`B365H/D/A`). Those files only describe matches that have already been
// played, which is why the live route could not use them: a forecast has to be
// made before kickoff. football-data also publishes a second, frequently
// refreshed file — `fixtures.csv` — that lists the *upcoming* fixtures of every
// division for the next few days, with the same bookmaker columns.
//
// Using it keeps the live path on the exact data the model was tuned against:
// same publisher, same `B365` book, same decimal-odds semantics. No key, no
// quota, no account.
//
// Fail-soft throughout: an unreachable host, a malformed row or a missing price
// yields no entry for that fixture, and the caller leaves the engine's pick
// alone rather than inventing a number.

import { parseCsv } from "./data/sources/githubDatasets";

const DEFAULT_URL = "https://www.football-data.co.uk/fixtures.csv";

/** football-data division code for the league slug the route asks about. */
const DIVISION_BY_SLUG: Record<string, string> = {
  "eng.1": "E0",
  "eng.2": "E1",
  "eng.3": "E2",
  "eng.4": "E3",
  "eng.5": "EC",
};

/** One upcoming fixture as football-data publishes it. */
export interface FixtureOddsRow {
  division: string;
  /** ISO date (`YYYY-MM-DD`), parsed from `DD/MM/YYYY`. */
  date: string;
  homeTeam: string;
  awayTeam: string;
  /** Decimal odds for home / draw / away, or null when that column is blank. */
  home: number | null;
  draw: number | null;
  away: number | null;
  /** Which book the price came from (`B365`, `Avg`, `Max`, `PP`). */
  source: string;
}

/**
 * Column preferences, best first. `B365` leads because that is the book the
 * +780 backtest was measured on, so live and historical pricing stay
 * comparable; `PP` (Pinnacle) is next as the sharpest available line, then the
 * consensus aggregates.
 */
const PRICE_SOURCES: { key: string; home: string; draw: string; away: string }[] = [
  { key: "B365", home: "B365H", draw: "B365D", away: "B365A" },
  { key: "PP", home: "PPH", draw: "PPD", away: "PPA" },
  { key: "Avg", home: "AvgH", draw: "AvgD", away: "AvgA" },
  { key: "Max", home: "MaxH", draw: "MaxD", away: "MaxA" },
];

function toDecimal(raw: string | undefined): number | null {
  if (raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed === "") return null;
  const value = Number(trimmed);
  if (!Number.isFinite(value) || value <= 1) return null;
  return value;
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
 * Parse the fixtures.csv document into odds rows, keeping only the requested
 * division. Pure and synchronous so it is testable without the network.
 */
export function parseFixturesCsv(csvText: string, division: string): FixtureOddsRow[] {
  const rows = parseCsv(csvText);
  if (rows.length < 2) return [];

  const header = rows[0].map((cell) => cell.replace(/^\uFEFF/, "").trim());
  const index = (name: string): number => header.indexOf(name);
  const iDiv = index("Div");
  const iDate = index("Date");
  const iHome = index("HomeTeam");
  const iAway = index("AwayTeam");
  if (iDiv < 0 || iDate < 0 || iHome < 0 || iAway < 0) return [];

  const sourceColumns = PRICE_SOURCES.map((source) => ({
    key: source.key,
    home: index(source.home),
    draw: index(source.draw),
    away: index(source.away),
  })).filter((source) => source.home >= 0 && source.draw >= 0 && source.away >= 0);
  if (sourceColumns.length === 0) return [];

  const out: FixtureOddsRow[] = [];
  for (let r = 1; r < rows.length; r += 1) {
    const row = rows[r];
    const div = (row[iDiv] ?? "").trim();
    if (div !== division) continue;

    const date = parseFixtureDate(row[iDate]);
    const homeTeam = (row[iHome] ?? "").trim();
    const awayTeam = (row[iAway] ?? "").trim();
    if (!date || !homeTeam || !awayTeam) continue;

    for (const source of sourceColumns) {
      const home = toDecimal(row[source.home]);
      const draw = toDecimal(row[source.draw]);
      const away = toDecimal(row[source.away]);
      if (home === null || draw === null || away === null) continue;
      out.push({ division: div, date, homeTeam, awayTeam, home, draw, away, source: source.key });
      break; // first complete book wins; never mix books inside one line
    }
  }
  return out;
}

/**
 * Fetch and parse the upcoming-fixture odds. Never throws: any transport or
 * parse failure returns an empty array and the caller degrades to the engine.
 */
export async function fetchUpcomingFixtureOdds(
  leagueSlug: string,
  options: { url?: string; timeoutMs?: number } = {},
): Promise<FixtureOddsRow[]> {
  const division = DIVISION_BY_SLUG[leagueSlug];
  if (!division) return [];

  const url = options.url ?? process.env.FOOTBALL_DATA_FIXTURES_URL ?? DEFAULT_URL;
  const timeoutMs = options.timeoutMs ?? 15_000;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      cache: "no-store",
      headers: { accept: "text/csv,text/plain,*/*" },
    });
    if (!response.ok) {
      console.log(`[football-data] fixtures.csv HTTP ${response.status} — no live odds this slate`);
      return [];
    }
    const text = await response.text();
    const rows = parseFixturesCsv(text, division);
    console.log(`[football-data] fixtures.csv: ${rows.length} priced ${division} fixture(s)`);
    return rows;
  } catch (error) {
    console.log(`[football-data] fixtures.csv unavailable (${String(error)}) — no live odds this slate`);
    return [];
  } finally {
    clearTimeout(timer);
  }
}
