import { readFile, readdir, stat } from "node:fs/promises";
import { basename, join } from "node:path";
import { parseCsv } from "../data/sources/githubDatasets";
import {
  ORACLE_ACADEMY_METRICS,
  queryOracleAcademy,
  type OracleAcademyHistoricalMatch,
} from "../data/oracleAcademy";
import {
  canonicalIdentityForStatsQuery,
} from "../data/oracleStatsService";
import {
  isSubjectForFixture,
  parseCanonicalMetricObservation,
  type CanonicalMetricObservation,
} from "../data/oracleContract";
import {
  BacktestDatasetError,
  ingestHistoricalDataset,
  type HistoricalBacktestDataset,
  type HistoricalFixture,
  type HistoricalMatchResult,
  type HistoricalOddsQuote,
} from "./ingestion";

export type HistoricalInputFormat =
  | "football-data-csv"
  | "statsbomb-matches-json"
  | "canonical-json";

export interface HistoricalLoaderPaths {
  /** Local CSV or JSON match file. No URL is fetched. */
  matches: string;
  /** Optional local JSON array of normalized HistoricalOddsQuote rows. */
  odds?: string;
  /** Optional local JSON array of normalized HistoricalMatchResult rows. */
  results?: string;
  /** Optional local StatsBomb events directory or event JSON file(s), used to derive past-match xG. */
  statsbomb_events?: string;
  /** Optional Phase 4 Academy history JSON (records or HistoricalMatch rows). */
  academy_history?: string;
  /** Optional archived Python-scraper observations (Phase 6 or Phase 10 Understat). */
  python_scraper_snapshots?: string;
}

export interface HistoricalLoaderOptions {
  format?: "auto" | HistoricalInputFormat;
  /** Explicit league identity for single-competition files without a usable code. */
  league_slug?: string;
  league_name?: string;
  /** Source wall-clock timezone. Most source exports omit an offset; default is UTC. */
  source_timezone?: string;
  /** Replay cutoff when the source has kickoff but no recorded prediction timestamp. */
  prediction_lead_minutes?: number;
  /** Needed only when a CSV has ordinary odds columns but no explicit closing columns. */
  single_snapshot_phase?: "decision" | "closing";
  /** Used only when the source omits kickoff time; otherwise such rows are skipped. */
  default_kickoff_time?: string;
  odds_source_name?: string;
}

export interface HistoricalLoadMetadata {
  format: HistoricalInputFormat;
  matches_file: string | null;
  rows_seen: number;
  fixtures_loaded: number;
  fixtures_skipped: number;
  decision_odds_loaded: number;
  closing_odds_loaded: number;
  results_loaded: number;
  statsbomb_event_matches_used: number;
  academy_observations_added: number;
  python_scraper_observations_used: number;
  python_scraper_observations_skipped: number;
  skipped_rows_by_reason: Record<string, number>;
  warnings: string[];
  /** Structural recognition is not proof of publisher authenticity. */
  provenance_note: string;
}

export interface HistoricalLoadResult {
  dataset: HistoricalBacktestDataset;
  metadata: HistoricalLoadMetadata;
}

interface ParsedSource {
  dataset: HistoricalBacktestDataset;
  format: HistoricalInputFormat;
  rows_seen: number;
  fixtures_skipped: number;
  skipped_rows_by_reason: Record<string, number>;
  warnings: string[];
}

interface FootballDate {
  date: string;
  year: number;
  month: number;
  day: number;
}

interface FootballClock {
  hour: number;
  minute: number;
  second: number;
}

interface OddsColumn {
  index: number;
  column: string;
  group: string;
  phase: "base" | "closing";
  market_label: string;
  selection: string;
  line: number | null;
}

interface OddsGroup {
  code: string;
  bookmaker: string | null;
  source_label: string;
}

const LEAGUE_CODES: Record<string, { slug: string; name: string }> = {
  E0: { slug: "eng.1", name: "Premier League" },
  E1: { slug: "eng.2", name: "Championship" },
  E2: { slug: "eng.3", name: "League One" },
  E3: { slug: "eng.4", name: "League Two" },
  SC0: { slug: "sco.1", name: "Scottish Premiership" },
  SC1: { slug: "sco.2", name: "Scottish Championship" },
  D1: { slug: "ger.1", name: "Bundesliga" },
  D2: { slug: "ger.2", name: "2. Bundesliga" },
  SP1: { slug: "esp.1", name: "La Liga" },
  SP2: { slug: "esp.2", name: "Segunda División" },
  I1: { slug: "ita.1", name: "Serie A" },
  I2: { slug: "ita.2", name: "Serie B" },
  F1: { slug: "fra.1", name: "Ligue 1" },
  F2: { slug: "fra.2", name: "Ligue 2" },
  N1: { slug: "ned.1", name: "Eredivisie" },
  P1: { slug: "por.1", name: "Primeira Liga" },
  B1: { slug: "bel.1", name: "Belgian Pro League" },
  T1: { slug: "tur.1", name: "Süper Lig" },
  G1: { slug: "gre.1", name: "Super League Greece" },
};

const H2H_GROUPS: readonly OddsGroup[] = [
  { code: "B365", bookmaker: "Bet365", source_label: "B365" },
  { code: "BW", bookmaker: "Bwin", source_label: "BW" },
  { code: "IW", bookmaker: "Interwetten", source_label: "IW" },
  { code: "PS", bookmaker: "Pinnacle", source_label: "PS" },
  { code: "WH", bookmaker: "William Hill", source_label: "WH" },
  { code: "VC", bookmaker: "BetVictor", source_label: "VC" },
  { code: "LB", bookmaker: "Ladbrokes", source_label: "LB" },
  { code: "Avg", bookmaker: null, source_label: "Average" },
  { code: "Max", bookmaker: null, source_label: "Maximum" },
];

const H2H_OUTCOMES = [
  { suffix: "H", selection: "Home" },
  { suffix: "D", selection: "Draw" },
  { suffix: "A", selection: "Away" },
] as const;

const PREMATCH_KEYS = new Set([
  "team_xG",
  "team_xGA",
  "goals_scored",
  "goals_conceded",
  "corner_average_per_game",
]);

const DEFAULT_OPTIONS: Required<Pick<
  HistoricalLoaderOptions,
  "source_timezone" | "prediction_lead_minutes" | "odds_source_name"
>> = {
  source_timezone: "UTC",
  prediction_lead_minutes: 30,
  odds_source_name: "football-data.co.uk-format CSV (local file)",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function valueString(value: unknown): string | null {
  if (typeof value === "string" && value.trim()) return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
}

function emptyMetadata(format: HistoricalInputFormat, matchesFile: string | null): HistoricalLoadMetadata {
  return {
    format,
    matches_file: matchesFile,
    rows_seen: 0,
    fixtures_loaded: 0,
    fixtures_skipped: 0,
    decision_odds_loaded: 0,
    closing_odds_loaded: 0,
    results_loaded: 0,
    statsbomb_event_matches_used: 0,
    academy_observations_added: 0,
    python_scraper_observations_used: 0,
    python_scraper_observations_skipped: 0,
    skipped_rows_by_reason: {},
    warnings: [],
    provenance_note: "Input format and fields are validated locally; that does not verify who published or archived the file.",
  };
}

function addSkip(metadata: Pick<HistoricalLoadMetadata, "skipped_rows_by_reason">, reason: string): void {
  metadata.skipped_rows_by_reason[reason] = (metadata.skipped_rows_by_reason[reason] ?? 0) + 1;
}

function normalizedHeader(value: string): string {
  return value.replace(/^\uFEFF/, "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function headerLookup(headers: readonly string[]): Map<string, number> {
  const lookup = new Map<string, number>();
  headers.forEach((header, index) => {
    const key = normalizedHeader(header);
    if (key && !lookup.has(key)) lookup.set(key, index);
  });
  return lookup;
}

function indexFor(lookup: ReadonlyMap<string, number>, ...aliases: string[]): number {
  for (const alias of aliases) {
    const index = lookup.get(normalizedHeader(alias));
    if (index !== undefined) return index;
  }
  return -1;
}

function cell(row: readonly string[], index: number): string | null {
  if (index < 0 || index >= row.length) return null;
  const value = row[index]?.trim();
  return value ? value : null;
}

function parseNumericCell(value: string | null): number | null {
  if (value === null || /^(?:-|n\/a|na|null)$/i.test(value)) return null;
  const parsed = Number(value.replace(/,/g, ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function parseScore(value: string | null): number | null {
  const parsed = parseNumericCell(value);
  return parsed !== null && Number.isInteger(parsed) && parsed >= 0 ? parsed : null;
}

function validateCalendarDate(year: number, month: number, day: number): string | null {
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) return null;
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
    return null;
  }
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function parseFootballDate(value: string | null): FootballDate | null {
  if (!value) return null;
  const normalized = value.trim();
  let year: number;
  let month: number;
  let day: number;
  const iso = normalized.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (iso) {
    year = Number(iso[1]);
    month = Number(iso[2]);
    day = Number(iso[3]);
  } else {
    // football-data.co.uk uses day/month/year; two-digit years use a documented
    // pivot of 70 (70-99 => 1970-1999; 00-69 => 2000-2069).
    const dayFirst = normalized.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/);
    if (!dayFirst) return null;
    day = Number(dayFirst[1]);
    month = Number(dayFirst[2]);
    year = Number(dayFirst[3]);
    if (year < 100) year += year >= 70 ? 1900 : 2000;
  }
  const date = validateCalendarDate(year, month, day);
  return date ? { date, year, month, day } : null;
}

function parseClock(value: string | null): FootballClock | null {
  if (!value) return null;
  const match = value.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?$/);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  const second = Number(match[3] ?? 0);
  if (hour > 23 || minute > 59 || second > 59) return null;
  return { hour, minute, second };
}

function zonedDateTimeToIso(date: FootballDate, clock: FootballClock, timeZone: string): string {
  const targetWallClock = Date.UTC(date.year, date.month - 1, date.day, clock.hour, clock.minute, clock.second);
  const formatter = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const readParts = (epoch: number) => {
    const values = Object.fromEntries(formatter.formatToParts(new Date(epoch))
      .filter((part) => part.type !== "literal")
      .map((part) => [part.type, Number(part.value)]));
    return {
      year: values.year ?? 0,
      month: values.month ?? 0,
      day: values.day ?? 0,
      hour: values.hour ?? 0,
      minute: values.minute ?? 0,
      second: values.second ?? 0,
    };
  };
  const matchesTarget = (parts: ReturnType<typeof readParts>) =>
    parts.year === date.year && parts.month === date.month && parts.day === date.day &&
    parts.hour === clock.hour && parts.minute === clock.minute && parts.second === clock.second;

  // Search from either side of the target date so both offsets are considered
  // during a repeated DST hour. A wall clock gap or ambiguous local time is
  // rejected rather than assigned an invented UTC instant.
  const candidates = new Set<number>();
  for (const start of [
    targetWallClock,
    targetWallClock - 36 * 60 * 60 * 1_000,
    targetWallClock + 36 * 60 * 60 * 1_000,
  ]) {
    let candidate = start;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const seen = readParts(candidate);
      const representedWallClock = Date.UTC(
        seen.year, seen.month - 1, seen.day, seen.hour, seen.minute, seen.second,
      );
      const offset = representedWallClock - candidate;
      candidate = targetWallClock - offset;
    }
    if (matchesTarget(readParts(candidate))) candidates.add(candidate);
  }
  if (candidates.size !== 1) {
    throw new Error(`The source kickoff time is invalid or ambiguous in timezone '${timeZone}'.`);
  }
  return new Date(candidates.values().next().value as number).toISOString();
}

function slugPart(value: string): string {
  return value.trim().toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "unknown";
}

function leagueForDivision(
  division: string | null,
  options: HistoricalLoaderOptions,
): { slug: string; name: string } | null {
  if (options.league_slug) {
    return { slug: options.league_slug, name: options.league_name ?? options.league_slug };
  }
  if (!division) return null;
  const known = LEAGUE_CODES[division.toUpperCase()];
  return known ?? {
    slug: `football-data-${slugPart(division)}`,
    name: options.league_name ?? `Football-data division ${division}`,
  };
}

function headerName(headers: readonly string[], index: number): string {
  return headers[index] ?? "";
}

function sourceGroup(code: string, configuredSource: string): OddsGroup {
  const known = H2H_GROUPS.find((group) => group.code.toLowerCase() === code.toLowerCase());
  if (known) return known;
  return { code, bookmaker: null, source_label: `${configuredSource} ${code}` };
}

function h2hColumns(headers: readonly string[], lookup: ReadonlyMap<string, number>): OddsColumn[] {
  const output: OddsColumn[] = [];
  for (const group of H2H_GROUPS) {
    for (const outcome of H2H_OUTCOMES) {
      const baseColumn = `${group.code}${outcome.suffix}`;
      const closeColumn = `${group.code}C${outcome.suffix}`;
      const baseIndex = indexFor(lookup, baseColumn);
      const closeIndex = indexFor(lookup, closeColumn);
      if (baseIndex >= 0) output.push({
        index: baseIndex,
        column: headerName(headers, baseIndex),
        group: group.code,
        phase: "base",
        market_label: "h2h",
        selection: outcome.selection,
        line: null,
      });
      if (closeIndex >= 0) output.push({
        index: closeIndex,
        column: headerName(headers, closeIndex),
        group: group.code,
        phase: "closing",
        market_label: "h2h",
        selection: outcome.selection,
        line: null,
      });
    }
  }
  return output;
}

function totalColumns(headers: readonly string[]): OddsColumn[] {
  const output: OddsColumn[] = [];
  headers.forEach((header, index) => {
    const match = header.replace(/^\uFEFF/, "").trim()
      .match(/^([A-Za-z0-9]+?)(C)?([><])(\d+(?:\.\d+)?)$/);
    if (!match) return;
    const group = match[1];
    const phase = match[2] ? "closing" : "base";
    const direction = match[3] === ">" ? "Over" : "Under";
    output.push({
      index,
      column: header,
      group,
      phase,
      market_label: "totals",
      selection: `${direction} ${Number(match[4])}`,
      line: Number(match[4]),
    });
  });
  return output;
}

function normalizedOddsForRow(
  row: readonly string[],
  columns: readonly OddsColumn[],
  fixture: HistoricalFixture,
  options: HistoricalLoaderOptions,
  warnings: Set<string>,
): HistoricalOddsQuote[] {
  const output: HistoricalOddsQuote[] = [];
  const groups = new Map<string, OddsColumn[]>();
  for (const column of columns) {
    const grouped = groups.get(column.group) ?? [];
    grouped.push(column);
    groups.set(column.group, grouped);
  }

  const kickoffMs = Date.parse(fixture.kickoff_at);
  const predictionMs = Date.parse(fixture.prediction_at);
  for (const [groupCode, groupColumns] of groups) {
    const hasClosing = groupColumns.some((column) => column.phase === "closing");
    const group = sourceGroup(groupCode, options.odds_source_name ?? DEFAULT_OPTIONS.odds_source_name);
    const selected = hasClosing
      ? groupColumns
      : options.single_snapshot_phase
        ? groupColumns.filter((column) => column.phase === "base")
        : [];
    if (!hasClosing && !options.single_snapshot_phase && groupColumns.some((column) => column.phase === "base")) {
      warnings.add(`Ignored ${groupCode} odds columns without an explicit closing counterpart; set single_snapshot_phase only when the file's snapshot semantics are known.`);
    }

    for (const column of selected) {
      const decimalOdds = parseNumericCell(cell(row, column.index));
      if (decimalOdds === null || decimalOdds <= 1) continue;
      const phase = hasClosing
        ? column.phase === "closing" ? "closing" : "decision"
        : options.single_snapshot_phase;
      if (!phase) continue;
      const observedAt = phase === "decision"
        ? new Date(predictionMs).toISOString()
        : new Date(kickoffMs - 1).toISOString();
      if (phase === "closing" && Date.parse(observedAt) < predictionMs) {
        warnings.add("A closing-odds timestamp could not be placed after prediction_at; reduce prediction_lead_minutes or use later source cutoffs.");
        continue;
      }
      output.push({
        fixture_id: fixture.id,
        phase,
        observed_at: observedAt,
        timestamp_basis: phase === "decision" ? "inferred-decision-cutoff" : "inferred-pre-kickoff-close",
        source_column: column.column,
        market_label: column.market_label,
        selection: column.selection,
        line: column.line,
        decimal_odds: decimalOdds,
        source: `${options.odds_source_name ?? DEFAULT_OPTIONS.odds_source_name} · ${group.source_label}`,
        bookmaker: group.bookmaker,
      });
    }
  }

  return output;
}

function sourceDateTime(
  dateValue: string | null,
  timeValue: string | null,
  defaultTime: string | undefined,
  timeZone: string,
): { kickoffAt: string; date: FootballDate; usedDefaultTime: boolean } | null {
  const date = parseFootballDate(dateValue);
  if (!date) return null;
  const clock = parseClock(timeValue) ?? (defaultTime ? parseClock(defaultTime) : null);
  if (!clock) return null;
  try {
    return {
      kickoffAt: zonedDateTimeToIso(date, clock, timeZone),
      date,
      usedDefaultTime: !parseClock(timeValue),
    };
  } catch {
    return null;
  }
}

function buildBoxScore(
  row: readonly string[],
  lookup: ReadonlyMap<string, number>,
  side: "home" | "away",
): HistoricalMatchResult["home_stats"] {
  const output: NonNullable<HistoricalMatchResult["home_stats"]> = {};
  const fields = side === "home" ? [
    ["shots", ["HS"]],
    ["shotsOnTarget", ["HST"]],
    ["corners", ["HC"]],
    ["fouls", ["HF"]],
    ["yellowCards", ["HY"]],
    ["redCards", ["HR"]],
    ["xg", ["HxG", "HomeXG", "Home_xG"]],
  ] as const : [
    ["shots", ["AS"]],
    ["shotsOnTarget", ["AST"]],
    ["corners", ["AC"]],
    ["fouls", ["AF"]],
    ["yellowCards", ["AY"]],
    ["redCards", ["AR"]],
    ["xg", ["AxG", "AwayXG", "Away_xG"]],
  ] as const;
  for (const [stat, aliases] of fields) {
    const index = indexFor(lookup, ...aliases);
    const value = parseNumericCell(cell(row, index));
    if (value !== null && value >= 0) {
      (output as Record<string, unknown>)[stat] = value;
    }
  }
  return Object.keys(output).length > 0 ? output : undefined;
}

function parseFootballDataCsvInternal(
  text: string,
  options: HistoricalLoaderOptions,
): ParsedSource {
  const rows = parseCsv(text);
  if (rows.length < 2) throw new BacktestDatasetError("football-data.csv", "requires a header and at least one data row.");
  const headers = rows[0] ?? [];
  const lookup = headerLookup(headers);
  const homeIndex = indexFor(lookup, "HomeTeam", "Home Team", "Home");
  const awayIndex = indexFor(lookup, "AwayTeam", "Away Team", "Away");
  const dateIndex = indexFor(lookup, "Date", "MatchDate");
  const timeIndex = indexFor(lookup, "Time", "KickOff", "Kickoff");
  const homeScoreIndex = indexFor(lookup, "FTHG", "HG", "HomeGoals", "Home_Score");
  const awayScoreIndex = indexFor(lookup, "FTAG", "AG", "AwayGoals", "Away_Score");
  const divisionIndex = indexFor(lookup, "Div", "Division", "League", "Competition");
  if ([homeIndex, awayIndex, dateIndex, homeScoreIndex, awayScoreIndex].some((index) => index < 0)) {
    throw new BacktestDatasetError(
      "football-data.csv.header",
      "expected Date, HomeTeam, AwayTeam, FTHG and FTAG columns (or their supported aliases).",
    );
  }

  const warnings = new Set<string>();
  const dataset: HistoricalBacktestDataset = { fixtures: [], odds: [], results: [] };
  const skippedRowsByReason: Record<string, number> = {};
  const sourceTimezone = options.source_timezone ?? DEFAULT_OPTIONS.source_timezone;
  const leadMinutes = options.prediction_lead_minutes ?? DEFAULT_OPTIONS.prediction_lead_minutes;
  const oddsColumns = [...h2hColumns(headers, lookup), ...totalColumns(headers)];
  const rowCount = rows.length - 1;
  let skipped = 0;
  if (timeIndex < 0 && !options.default_kickoff_time) {
    warnings.add("The source has no kickoff-time column; rows are skipped unless default_kickoff_time is supplied explicitly.");
  }
  warnings.add(`Source kickoff clocks are interpreted in ${sourceTimezone}; the file does not carry a timezone offset.`);
  warnings.add("The football-data CSV structure has no neutral-site flag; imported fixtures default to neutral_site=false.");
  if (oddsColumns.some((column) => column.phase === "base")) {
    warnings.add("CSV price columns do not carry quote timestamps. Paired non-C columns are replayed at the configured decision cutoff; C-suffixed columns are timestamped one millisecond before kickoff. See timestamp_basis on each quote.");
  }

  for (let rowIndex = 1; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex] ?? [];
    const homeTeam = cell(row, homeIndex);
    const awayTeam = cell(row, awayIndex);
    const rawDivision = cell(row, divisionIndex);
    const league = leagueForDivision(rawDivision, options);
    const dateTime = sourceDateTime(
      cell(row, dateIndex),
      cell(row, timeIndex),
      options.default_kickoff_time,
      sourceTimezone,
    );
    const homeScore = parseScore(cell(row, homeScoreIndex));
    const awayScore = parseScore(cell(row, awayScoreIndex));
    let reason: string | null = null;
    if (!homeTeam || !awayTeam) reason = "missing-team-name";
    else if (!league) reason = "missing-league-identity";
    else if (!dateTime) reason = "missing-or-invalid-date-time";
    else if (homeScore === null || awayScore === null) reason = "missing-or-invalid-final-score";
    else if (homeTeam.localeCompare(awayTeam, undefined, { sensitivity: "accent" }) === 0) reason = "same-home-and-away-team";
    if (reason) {
      skipped += 1;
      addSkip({ skipped_rows_by_reason: skippedRowsByReason }, reason);
      continue;
    }
    if (!homeTeam || !awayTeam || !league || !dateTime || homeScore === null || awayScore === null) continue;

    const kickoffMs = Date.parse(dateTime.kickoffAt);
    const predictionAt = new Date(kickoffMs - leadMinutes * 60_000).toISOString();
    const id = `fdata:${league.slug}:${dateTime.date.date}:${dateTime.kickoffAt.slice(11, 16)}:${slugPart(homeTeam)}:${slugPart(awayTeam)}`;
    const fixture: HistoricalFixture = {
      id,
      league_slug: league.slug,
      league_name: options.league_name ?? league.name,
      kickoff_at: dateTime.kickoffAt,
      prediction_at: predictionAt,
      prediction_time_basis: "inferred-lead-time",
      home_team: homeTeam,
      away_team: awayTeam,
      neutral_site: false,
    };
    if (dateTime.usedDefaultTime) {
      warnings.add("One or more rows used default_kickoff_time; those kickoff instants are configured assumptions, not source-reported times.");
    }
    const homeStats = buildBoxScore(row, lookup, "home");
    const awayStats = buildBoxScore(row, lookup, "away");
    dataset.fixtures.push(fixture);
    dataset.results.push({
      fixture_id: id,
      home_score: homeScore,
      away_score: awayScore,
      ...(homeStats ? { home_stats: homeStats } : {}),
      ...(awayStats ? { away_stats: awayStats } : {}),
    });
    dataset.odds.push(...normalizedOddsForRow(row, oddsColumns, fixture, options, warnings));
  }
  if ((skippedRowsByReason["missing-or-invalid-date-time"] ?? 0) > 0 && !options.default_kickoff_time) {
    warnings.add("Rows with missing or invalid source kickoff times were omitted; no time was invented.");
  }

  return {
    dataset,
    format: "football-data-csv",
    rows_seen: rowCount,
    fixtures_skipped: skipped,
    skipped_rows_by_reason: skippedRowsByReason,
    warnings: [...warnings],
  };
}

function jsonRecordArray(value: unknown, path: string, arrayKeys: readonly string[]): unknown[] {
  if (Array.isArray(value)) return value;
  if (isRecord(value)) {
    for (const key of arrayKeys) {
      if (Array.isArray(value[key])) return value[key] as unknown[];
    }
  }
  throw new BacktestDatasetError(path, `expected an array or an object with ${arrayKeys.join(" or ")} array.`);
}

function parseIsoDate(value: unknown): FootballDate | null {
  if (!isNonEmptyString(value)) return null;
  const match = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = validateCalendarDate(year, month, day);
  return date ? { date, year, month, day } : null;
}

function idValue(value: unknown): string | null {
  const text = valueString(value);
  return text && text.trim() ? text.trim() : null;
}

function nonNegativeScore(value: unknown): number | null {
  if (typeof value !== "number" && typeof value !== "string") return null;
  const numberValue = Number(value);
  return Number.isInteger(numberValue) && Number.isFinite(numberValue) && numberValue >= 0
    ? numberValue
    : null;
}

function parseStatsBombMatchesInternal(
  input: unknown,
  options: HistoricalLoaderOptions,
): ParsedSource {
  const matches = jsonRecordArray(input, "statsbomb.matches", ["matches"]);
  const dataset: HistoricalBacktestDataset = { fixtures: [], odds: [], results: [] };
  const warnings = new Set<string>();
  const skippedRowsByReason: Record<string, number> = {};
  const sourceTimezone = options.source_timezone ?? DEFAULT_OPTIONS.source_timezone;
  const leadMinutes = options.prediction_lead_minutes ?? DEFAULT_OPTIONS.prediction_lead_minutes;
  let skipped = 0;

  warnings.add(`StatsBomb kickoff clocks are interpreted in ${sourceTimezone}; the source field has no timezone offset.`);
  warnings.add("StatsBomb match metadata does not provide bookmaker closing odds; no odds are inferred from scores or events.");
  warnings.add("StatsBomb match records do not include a prediction timestamp; prediction_at uses the configured lead time before kickoff.");
  if (matches.some((candidate) => !isRecord(candidate) || typeof candidate.neutral_site !== "boolean")) {
    warnings.add("At least one StatsBomb record lacks a neutral-site flag; missing values default to neutral_site=false.");
  }

  matches.forEach((candidate) => {
    const match = isRecord(candidate) ? candidate : null;
    const competition = match && isRecord(match.competition) ? match.competition : null;
    const season = match && isRecord(match.season) ? match.season : null;
    const home = match && isRecord(match.home_team) ? match.home_team : null;
    const away = match && isRecord(match.away_team) ? match.away_team : null;
    const matchId = match ? idValue(match.match_id) : null;
    const rawCompetitionId = competition ? idValue(competition.competition_id) : null;
    const competitionId = rawCompetitionId ?? options.league_slug ?? null;
    const date = match ? parseIsoDate(match.match_date) : null;
    const clock = match ? parseClock(isNonEmptyString(match.kick_off) ? match.kick_off : null) : null;
    const homeTeam = home ? idValue(home.home_team_name) : null;
    const awayTeam = away ? idValue(away.away_team_name) : null;
    const homeScore = match ? nonNegativeScore(match.home_score) : null;
    const awayScore = match ? nonNegativeScore(match.away_score) : null;
    const competitionName = competition
      ? idValue(competition.competition_name) ?? options.league_name ?? null
      : options.league_name ?? null;

    let reason: string | null = null;
    if (!match || !matchId) reason = "missing-match-id";
    else if (!competitionId || !competitionName) reason = "missing-competition-identity";
    else if (!date || !clock) reason = "missing-or-invalid-match-date-or-kickoff";
    else if (!homeTeam || !awayTeam) reason = "missing-team-name";
    else if (homeScore === null || awayScore === null) reason = "match-not-completed-or-missing-score";
    else if (homeTeam.localeCompare(awayTeam, undefined, { sensitivity: "accent" }) === 0) reason = "same-home-and-away-team";
    if (reason) {
      skipped += 1;
      addSkip({ skipped_rows_by_reason: skippedRowsByReason }, reason);
      return;
    }
    if (!matchId || !competitionId || !date || !clock || !homeTeam || !awayTeam ||
      homeScore === null || awayScore === null || !competitionName) return;

    let kickoffAt: string;
    try {
      kickoffAt = zonedDateTimeToIso(date, clock, sourceTimezone);
    } catch {
      skipped += 1;
      addSkip({ skipped_rows_by_reason: skippedRowsByReason }, "invalid-timezone-or-kickoff");
      return;
    }
    const leagueSlug = options.league_slug ?? `statsbomb-${slugPart(competitionId)}`;
    const leagueTitle = options.league_name ?? competitionName;
    const seasonName = season ? idValue(season.season_name) : null;
    const fixture: HistoricalFixture = {
      id: `statsbomb:${matchId}`,
      league_slug: leagueSlug,
      league_name: seasonName ? `${leagueTitle} ${seasonName}` : leagueTitle,
      kickoff_at: kickoffAt,
      prediction_at: new Date(Date.parse(kickoffAt) - leadMinutes * 60_000).toISOString(),
      prediction_time_basis: "inferred-lead-time",
      home_team: homeTeam,
      away_team: awayTeam,
      neutral_site: typeof match?.neutral_site === "boolean" ? match.neutral_site : false,
    };
    dataset.fixtures.push(fixture);
    dataset.results.push({ fixture_id: fixture.id, home_score: homeScore, away_score: awayScore });
  });

  return {
    dataset,
    format: "statsbomb-matches-json",
    rows_seen: matches.length,
    fixtures_skipped: skipped,
    skipped_rows_by_reason: skippedRowsByReason,
    warnings: [...warnings],
  };
}

function parseCanonicalJsonInternal(input: unknown): ParsedSource {
  let fixtures: unknown[];
  let odds: unknown[] = [];
  let results: unknown[] = [];
  if (Array.isArray(input)) {
    fixtures = input;
  } else if (isRecord(input) && Array.isArray(input.fixtures)) {
    fixtures = input.fixtures;
    if (Array.isArray(input.odds)) odds = input.odds;
    if (Array.isArray(input.results)) results = input.results;
  } else {
    throw new BacktestDatasetError("canonical-json", "expected a fixture array or { fixtures, odds, results } object.");
  }
  const dataset = ingestHistoricalDataset({ fixtures, odds, results });
  return {
    dataset,
    format: "canonical-json",
    rows_seen: fixtures.length,
    fixtures_skipped: 0,
    skipped_rows_by_reason: {},
    warnings: [],
  };
}

function parseJsonText(text: string, path: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new BacktestDatasetError(path, "contains invalid JSON.");
  }
}

function validAcademyAvailability(value: string): boolean {
  const candidate = value.trim();
  if (parseIsoDate(candidate)) return true;
  const match = candidate.match(/^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/);
  return Boolean(match && parseIsoDate(match[1]) && Number.isFinite(Date.parse(candidate)));
}

function normalizeAcademyRecord(value: unknown, index: number): OracleAcademyHistoricalMatch {
  const path = `academy_history[${index}]`;
  if (!isRecord(value)) throw new BacktestDatasetError(path, "expected a history record object.");
  if (isNonEmptyString(value.competition_slug) && isNonEmptyString(value.home_team) &&
    isNonEmptyString(value.away_team) && isNonEmptyString(value.available_at) &&
    isRecord(value.home) && isRecord(value.away)) {
    if (!validAcademyAvailability(value.available_at)) {
      throw new BacktestDatasetError(`${path}.available_at`, "expected a valid ISO date or timezone-qualified date-time.");
    }
    const parseSide = (side: Record<string, unknown>, sidePath: string) => {
      const output: OracleAcademyHistoricalMatch["home"] = {};
      for (const key of ["goals", "xg", "corners"] as const) {
        const raw = side[key];
        if (raw === undefined || raw === null) continue;
        const numberValue = typeof raw === "number" ? raw : Number(raw);
        if (!Number.isFinite(numberValue) || numberValue < 0) {
          throw new BacktestDatasetError(`${sidePath}.${key}`, "expected a finite non-negative number.");
        }
        output[key] = numberValue;
      }
      return output;
    };
    return {
      competition_slug: value.competition_slug.trim(),
      home_team: value.home_team.trim(),
      away_team: value.away_team.trim(),
      available_at: value.available_at.trim(),
      home: parseSide(value.home, `${path}.home`),
      away: parseSide(value.away, `${path}.away`),
    };
  }

  // Phase 4's HistoricalMatch export uses camelCase and does not claim xG or
  // corners when those fields were not stored in its source layer.
  if (isNonEmptyString(value.leagueSlug) && isNonEmptyString(value.homeTeam) &&
    isNonEmptyString(value.awayTeam) && isNonEmptyString(value.matchDate)) {
    const historyDate = value.matchDate.slice(0, 10);
    if (!parseIsoDate(historyDate)) {
      throw new BacktestDatasetError(`${path}.matchDate`, "expected a valid ISO match date.");
    }
    const homeGoals = parseScore(value.homeGoals == null ? null : String(value.homeGoals));
    const awayGoals = parseScore(value.awayGoals == null ? null : String(value.awayGoals));
    if (homeGoals === null || awayGoals === null) {
      throw new BacktestDatasetError(path, "HistoricalMatch rows require numeric homeGoals and awayGoals.");
    }
    return {
      competition_slug: value.leagueSlug.trim(),
      home_team: value.homeTeam.trim(),
      away_team: value.awayTeam.trim(),
      available_at: historyDate,
      home: { goals: homeGoals },
      away: { goals: awayGoals },
    };
  }
  throw new BacktestDatasetError(path, "unrecognized Phase 4 Academy history row.");
}

function academyHistoryFromFile(value: unknown): OracleAcademyHistoricalMatch[] {
  const records = jsonRecordArray(value, "academy_history", ["records", "matches"]);
  return records.map(normalizeAcademyRecord);
}

function academyRowsFromDataset(dataset: HistoricalBacktestDataset): OracleAcademyHistoricalMatch[] {
  const resultsById = new Map(dataset.results.map((result) => [result.fixture_id, result]));
  return dataset.fixtures.flatMap((fixture) => {
    const result = resultsById.get(fixture.id);
    if (!result) return [];
    // Result completion time is absent from common CSV/JSON exports. Date-only
    // availability makes Academy exclude same-day rows rather than guess ordering.
    const availableAt = fixture.kickoff_at.slice(0, 10);
    return [{
      competition_slug: fixture.league_slug,
      home_team: fixture.home_team,
      away_team: fixture.away_team,
      available_at: availableAt,
      home: {
        goals: result.home_score,
        ...(typeof result.home_stats?.xg === "number" ? { xg: result.home_stats.xg } : {}),
        ...(typeof result.home_stats?.corners === "number" ? { corners: result.home_stats.corners } : {}),
      },
      away: {
        goals: result.away_score,
        ...(typeof result.away_stats?.xg === "number" ? { xg: result.away_stats.xg } : {}),
        ...(typeof result.away_stats?.corners === "number" ? { corners: result.away_stats.corners } : {}),
      },
    }];
  });
}

function statsBombEventList(value: unknown, path: string): { match_id?: string; events: unknown[] } {
  if (Array.isArray(value)) return { events: value };
  if (!isRecord(value)) throw new BacktestDatasetError(path, "expected a StatsBomb event array or { events } object.");
  if (!Array.isArray(value.events)) throw new BacktestDatasetError(path, "expected an events array.");
  const matchId = idValue(value.match_id);
  return {
    ...(matchId ? { match_id: matchId } : {}),
    events: value.events,
  };
}

function xgFromStatsBombEvents(
  events: readonly unknown[],
  fixture: HistoricalFixture,
): { home: number; away: number } | null {
  let homeXg = 0;
  let awayXg = 0;
  let shotCount = 0;
  let valid = true;
  const homeKey = slugPart(fixture.home_team);
  const awayKey = slugPart(fixture.away_team);
  for (const value of events) {
    if (!isRecord(value) || !isRecord(value.type) || value.type.name !== "Shot") continue;
    shotCount += 1;
    const shot = isRecord(value.shot) ? value.shot : null;
    const team = isRecord(value.team) ? value.team : null;
    const teamName = team ? idValue(team.name) : null;
    const xg = shot ? parseNumericCell(valueString(shot.statsbomb_xg)) : null;
    if (xg === null || xg < 0 || xg > 1 || !teamName) {
      valid = false;
      continue;
    }
    if (slugPart(teamName) === homeKey) homeXg += xg;
    else if (slugPart(teamName) === awayKey) awayXg += xg;
    else valid = false;
  }
  return valid && shotCount > 0 ? { home: homeXg, away: awayXg } : null;
}

function withStatsBombXg(
  dataset: HistoricalBacktestDataset,
  fixtureId: string,
  events: readonly unknown[],
): { dataset: HistoricalBacktestDataset; used: boolean } {
  const fixture = dataset.fixtures.find((candidate) => candidate.id === fixtureId);
  if (!fixture) return { dataset, used: false };
  const xg = xgFromStatsBombEvents(events, fixture);
  if (!xg) return { dataset, used: false };
  const resultIndex = dataset.results.findIndex((result) => result.fixture_id === fixture.id);
  if (resultIndex < 0) return { dataset, used: false };
  const result = dataset.results[resultIndex];
  if (!result) return { dataset, used: false };
  const hasHomeXg = typeof result.home_stats?.xg === "number";
  const hasAwayXg = typeof result.away_stats?.xg === "number";
  if (hasHomeXg && hasAwayXg) return { dataset, used: false };
  const results = [...dataset.results];
  results[resultIndex] = {
    ...result,
    home_stats: {
      ...result.home_stats,
      ...(hasHomeXg ? {} : { xg: xg.home }),
    },
    away_stats: {
      ...result.away_stats,
      ...(hasAwayXg ? {} : { xg: xg.away }),
    },
  };
  return { dataset: { ...dataset, results }, used: true };
}

async function addStatsBombEventFiles(
  dataset: HistoricalBacktestDataset,
  eventPath: string,
): Promise<{ dataset: HistoricalBacktestDataset; matchesUsed: number; warnings: string[] }> {
  const warnings = new Set<string>();
  const statsBombFixtures = dataset.fixtures.filter((fixture) => fixture.id.startsWith("statsbomb:"));
  if (statsBombFixtures.length === 0) {
    warnings.add("A StatsBomb events path was supplied, but no StatsBomb match fixtures were loaded.");
    return { dataset, matchesUsed: 0, warnings: [...warnings] };
  }

  let pathStats: Awaited<ReturnType<typeof stat>>;
  try {
    pathStats = await stat(eventPath);
  } catch {
    throw new BacktestDatasetError(eventPath, "could not read local StatsBomb events path.");
  }
  let current = dataset;
  let eventSetsRead = 0;
  let matchesUsed = 0;
  if (pathStats.isDirectory()) {
    const names = new Set(await readdir(eventPath));
    for (const fixture of statsBombFixtures) {
      const matchId = fixture.id.slice("statsbomb:".length);
      const fileName = `${matchId}.json`;
      if (!names.has(fileName)) continue;
      const input = await readJsonFile(join(eventPath, fileName), "StatsBomb events");
      const eventData = statsBombEventList(input, join(eventPath, fileName));
      eventSetsRead += 1;
      if (eventData.match_id && eventData.match_id !== matchId) {
        warnings.add(`StatsBomb event file ${fileName} has a different match_id and was ignored.`);
        continue;
      }
      const added = withStatsBombXg(current, fixture.id, eventData.events);
      current = added.dataset;
      if (added.used) matchesUsed += 1;
      else warnings.add(`StatsBomb event file ${fileName} did not add shot xG; check event identity, xG values, and existing result xG.`);
    }
  } else {
    const input = await readJsonFile(eventPath, "StatsBomb events");
    if (isRecord(input) && isRecord(input.events_by_match)) {
      for (const [matchId, eventValue] of Object.entries(input.events_by_match)) {
        const fixtureId = `statsbomb:${matchId}`;
        const eventData = statsBombEventList(eventValue, `${eventPath}.events_by_match.${matchId}`);
        eventSetsRead += 1;
        if (eventData.match_id && eventData.match_id !== matchId) {
          warnings.add(`StatsBomb event entry ${matchId} has a different match_id and was ignored.`);
          continue;
        }
        const added = withStatsBombXg(current, fixtureId, eventData.events);
        current = added.dataset;
        if (added.used) matchesUsed += 1;
        else warnings.add(`StatsBomb event entry ${matchId} did not add shot xG; check event identity, xG values, and existing result xG.`);
      }
    } else {
      const eventData = statsBombEventList(input, eventPath);
      const matchId = eventData.match_id ?? basename(eventPath).replace(/\.json$/i, "");
      if (!matchId) throw new BacktestDatasetError(eventPath, "match_id or a numeric match-id filename is required for StatsBomb events.");
      eventSetsRead += 1;
      const added = withStatsBombXg(current, `statsbomb:${matchId}`, eventData.events);
      current = added.dataset;
      if (added.used) matchesUsed += 1;
      else warnings.add(`StatsBomb event file ${basename(eventPath)} did not add shot xG; check event identity, xG values, and existing result xG.`);
    }
  }
  if (eventSetsRead === 0) warnings.add("No StatsBomb event JSON files matched the loaded match IDs.");
  return { dataset: current, matchesUsed, warnings: [...warnings] };
}

function dedupeAcademyRows(
  rows: readonly OracleAcademyHistoricalMatch[],
): OracleAcademyHistoricalMatch[] {
  const seen = new Set<string>();
  return rows.filter((row) => {
    const key = [
      slugPart(row.competition_slug),
      slugPart(row.home_team),
      slugPart(row.away_team),
      row.available_at.slice(0, 10),
    ].join("|");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function matchQueryForFixture(fixture: HistoricalFixture) {
  return {
    leagueSlug: fixture.league_slug,
    eventId: fixture.id,
    homeTeam: fixture.home_team,
    awayTeam: fixture.away_team,
    date: fixture.kickoff_at,
    state: "pre" as const,
  };
}

function addAcademyObservations(
  dataset: HistoricalBacktestDataset,
  rows: readonly OracleAcademyHistoricalMatch[],
): { dataset: HistoricalBacktestDataset; added: number } {
  if (rows.length === 0) return { dataset, added: 0 };
  let added = 0;
  const fixtures = dataset.fixtures.map((fixture) => {
    const query = matchQueryForFixture(fixture);
    const result = queryOracleAcademy({
      match: query,
      fixture: canonicalIdentityForStatsQuery(query),
      requested_fields: ORACLE_ACADEMY_METRICS,
      as_of_date: fixture.prediction_at,
    }, rows, () => Date.parse(fixture.prediction_at));
    if (result.observations.length === 0) return fixture;
    const existing = fixture.pre_match_observations ?? [];
    const observations = [...existing, ...result.observations];
    added += result.observations.length;
    return { ...fixture, pre_match_observations: observations };
  });
  return { dataset: { ...dataset, fixtures }, added };
}

interface SnapshotRecord {
  fixture_id?: string;
  canonical_event_id?: string;
  kind?: string;
  observations: unknown[];
}

function pythonScraperSnapshotRecords(value: unknown): SnapshotRecord[] {
  if (Array.isArray(value)) {
    return value.flatMap((snapshot) => {
      if (!isRecord(snapshot)) return [];
      if (snapshot.kind === "failure") return [{ kind: "failure", observations: [] }];
      if (!Array.isArray(snapshot.observations)) return [];
      return [{
        ...(isNonEmptyString(snapshot.fixture_id) ? { fixture_id: snapshot.fixture_id.trim() } : {}),
        ...(isNonEmptyString(snapshot.canonical_event_id)
          ? { canonical_event_id: snapshot.canonical_event_id.trim() }
          : {}),
        ...(isNonEmptyString(snapshot.kind) ? { kind: snapshot.kind } : {}),
        observations: snapshot.observations,
      }];
    });
  }
  if (!isRecord(value)) throw new BacktestDatasetError("python_scraper_snapshots", "expected a Python-scraper JSON response or snapshot array.");
  if (value.kind === "failure") return [{ kind: "failure", observations: [] }];
  if (Array.isArray(value.snapshots)) return pythonScraperSnapshotRecords(value.snapshots);
  if (Array.isArray(value.observations)) {
    return [{
      ...(isNonEmptyString(value.fixture_id) ? { fixture_id: value.fixture_id.trim() } : {}),
      ...(isNonEmptyString(value.canonical_event_id) ? { canonical_event_id: value.canonical_event_id.trim() } : {}),
      ...(isNonEmptyString(value.kind) ? { kind: value.kind } : {}),
      observations: value.observations,
    }];
  }
  throw new BacktestDatasetError("python_scraper_snapshots", "expected a kind/observations response or snapshots array.");
}

function addPythonScraperObservations(
  dataset: HistoricalBacktestDataset,
  input: unknown,
): { dataset: HistoricalBacktestDataset; used: number; skipped: number; warnings: string[] } {
  const snapshots = pythonScraperSnapshotRecords(input);
  const warnings = new Set<string>();
  const fixturesById = new Map(dataset.fixtures.map((fixture) => [fixture.id, fixture]));
  const fixturesByEvent = new Map(dataset.fixtures.map((fixture) => {
    const identity = canonicalIdentityForStatsQuery(matchQueryForFixture(fixture));
    return [identity.canonical_event_id, fixture] as const;
  }));
  const observationsByFixture = new Map<string, CanonicalMetricObservation[]>();
  let used = 0;
  let skipped = 0;

  for (const snapshot of snapshots) {
    if (snapshot.kind === "failure") {
      warnings.add("A Python-scraper snapshot contained a failure response; it contributed no observations.");
      continue;
    }
    for (const raw of snapshot.observations) {
      const parsed = parseCanonicalMetricObservation(raw);
      if (!parsed.success) {
        skipped += 1;
        continue;
      }
      const observation = parsed.data as CanonicalMetricObservation;
      const fixture = snapshot.fixture_id
        ? fixturesById.get(snapshot.fixture_id)
        : snapshot.canonical_event_id
          ? fixturesByEvent.get(snapshot.canonical_event_id)
          : fixturesByEvent.get(observation.subject.canonical_event_id);
      if (!fixture) {
        skipped += 1;
        continue;
      }
      const identity = canonicalIdentityForStatsQuery(matchQueryForFixture(fixture));
      if (snapshot.canonical_event_id && snapshot.canonical_event_id !== identity.canonical_event_id) {
        skipped += 1;
        continue;
      }
      if (!isSubjectForFixture(observation.subject, identity) ||
        !["soccerdata", "qiuxiaoce", "Understat"].includes(observation.provenance.source_name) ||
        observation.provenance.fetch_method !== "python_scraper" ||
        !PREMATCH_KEYS.has(observation.metric)) {
        skipped += 1;
        continue;
      }
      const predictionMs = Date.parse(fixture.prediction_at);
      const predictionDate = new Date(predictionMs).toISOString().slice(0, 10);
      if (Date.parse(observation.provenance.timestamp) > predictionMs ||
        observation.provenance.as_of_date > predictionDate) {
        skipped += 1;
        warnings.add("Python-scraper observations dated after a fixture's replay cutoff were excluded to prevent look-ahead.");
        continue;
      }
      const values = observationsByFixture.get(fixture.id) ?? [];
      values.push(observation);
      observationsByFixture.set(fixture.id, values);
      used += 1;
    }
  }

  const fixtures = dataset.fixtures.map((fixture) => {
    const newObservations = observationsByFixture.get(fixture.id) ?? [];
    if (newObservations.length === 0) return fixture;
    return {
      ...fixture,
      pre_match_observations: [...(fixture.pre_match_observations ?? []), ...newObservations],
    };
  });
  return { dataset: { ...dataset, fixtures }, used, skipped, warnings: [...warnings] };
}

function completeReport(
  parsed: ParsedSource,
  matchesFile: string | null,
  academyRows: readonly OracleAcademyHistoricalMatch[],
  pythonSnapshotInput?: unknown,
): HistoricalLoadResult {
  const metadata = emptyMetadata(parsed.format, matchesFile);
  metadata.rows_seen = parsed.rows_seen;
  metadata.fixtures_skipped = parsed.fixtures_skipped;
  metadata.skipped_rows_by_reason = { ...parsed.skipped_rows_by_reason };
  metadata.warnings.push(...parsed.warnings);

  const historyRows = dedupeAcademyRows([
    ...academyRowsFromDataset(parsed.dataset),
    ...academyRows,
  ]);
  let dataset = parsed.dataset;
  const academy = addAcademyObservations(dataset, historyRows);
  dataset = academy.dataset;
  metadata.academy_observations_added = academy.added;

  if (pythonSnapshotInput !== undefined) {
    const python = addPythonScraperObservations(dataset, pythonSnapshotInput);
    dataset = python.dataset;
    metadata.python_scraper_observations_used = python.used;
    metadata.python_scraper_observations_skipped = python.skipped;
    metadata.warnings.push(...python.warnings);
  }

  const validated = ingestHistoricalDataset(dataset);
  metadata.fixtures_loaded = validated.fixtures.length;
  metadata.decision_odds_loaded = validated.odds.filter((quote) => quote.phase === "decision").length;
  metadata.closing_odds_loaded = validated.odds.filter((quote) => quote.phase === "closing").length;
  metadata.results_loaded = validated.results.length;
  return { dataset: validated, metadata };
}

function validateOptions(options: HistoricalLoaderOptions): void {
  const lead = options.prediction_lead_minutes ?? DEFAULT_OPTIONS.prediction_lead_minutes;
  if (!Number.isFinite(lead) || lead < 1 || lead > 720) {
    throw new BacktestDatasetError("prediction_lead_minutes", "must be between 1 and 720 minutes.");
  }
  if (options.default_kickoff_time !== undefined && !parseClock(options.default_kickoff_time)) {
    throw new BacktestDatasetError("default_kickoff_time", "must use HH:mm or HH:mm:ss format.");
  }
  if (options.source_timezone !== undefined) {
    try {
      new Intl.DateTimeFormat("en", { timeZone: options.source_timezone }).format(new Date(0));
    } catch {
      throw new BacktestDatasetError("source_timezone", "must be a valid IANA timezone.");
    }
  }
}

/** Parse a local football-data.co.uk-format CSV using actual column names. */
export function parseFootballDataCsv(
  text: string,
  options: HistoricalLoaderOptions = {},
): HistoricalLoadResult {
  validateOptions(options);
  const parsed = parseFootballDataCsvInternal(text, options);
  return completeReport(parsed, null, []);
}

/** Parse a local StatsBomb Open Data `matches/*.json` array (or matches wrapper). */
export function parseStatsBombMatchesJson(
  input: unknown,
  options: HistoricalLoaderOptions = {},
): HistoricalLoadResult {
  validateOptions(options);
  const parsed = parseStatsBombMatchesInternal(input, options);
  return completeReport(parsed, null, []);
}

function parseOddsSidecar(value: unknown): unknown[] {
  return jsonRecordArray(value, "odds", ["odds"]);
}

function parseResultsSidecar(value: unknown): unknown[] {
  return jsonRecordArray(value, "results", ["results"]);
}

async function readJsonFile(filePath: string, logicalName: string): Promise<unknown> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch {
    throw new BacktestDatasetError(filePath, `could not read local ${logicalName} file.`);
  }
  return parseJsonText(text, filePath);
}

function detectFormat(filePath: string, options: HistoricalLoaderOptions, text: string): HistoricalInputFormat {
  if (options.format && options.format !== "auto") return options.format;
  if (filePath.toLowerCase().endsWith(".csv")) return "football-data-csv";
  try {
    const input = JSON.parse(text) as unknown;
    if (isRecord(input) && Array.isArray(input.fixtures)) return "canonical-json";
    if (Array.isArray(input)) {
      const first = input.find((value) => value !== null);
      if (isRecord(first) && "match_id" in first && "home_team" in first) return "statsbomb-matches-json";
      if (isRecord(first) && "league_slug" in first && "kickoff_at" in first) return "canonical-json";
    }
    if (isRecord(input) && Array.isArray(input.matches)) return "statsbomb-matches-json";
  } catch {
    throw new BacktestDatasetError(filePath, "contains invalid JSON.");
  }
  throw new BacktestDatasetError(filePath, "could not identify CSV, StatsBomb matches JSON, or canonical backtest JSON.");
}

/**
 * Read one or more local historical files, normalize their source structures,
 * add point-in-time Oracle Academy and archived Python-scraper observations, then
 * strictly validate the combined backtest dataset. This function does no fetch
 * or other network I/O.
 */
export async function loadHistoricalBacktestFiles(
  paths: HistoricalLoaderPaths,
  options: HistoricalLoaderOptions = {},
): Promise<HistoricalLoadResult> {
  validateOptions(options);
  let matchesText: string;
  try {
    matchesText = await readFile(paths.matches, "utf8");
  } catch {
    throw new BacktestDatasetError(paths.matches, "could not read local matches file.");
  }
  const format = detectFormat(paths.matches, options, matchesText);
  let parsed: ParsedSource;
  if (format === "football-data-csv") {
    parsed = parseFootballDataCsvInternal(matchesText, options);
  } else {
    const input = parseJsonText(matchesText, paths.matches);
    if (format === "statsbomb-matches-json") parsed = parseStatsBombMatchesInternal(input, options);
    else parsed = parseCanonicalJsonInternal(input);
  }

  const dataset: HistoricalBacktestDataset = {
    ...parsed.dataset,
    odds: [...parsed.dataset.odds],
    results: [...parsed.dataset.results],
  };
  if (paths.odds) dataset.odds.push(...parseOddsSidecar(await readJsonFile(paths.odds, "odds")) as HistoricalOddsQuote[]);
  if (paths.results) dataset.results.push(...parseResultsSidecar(await readJsonFile(paths.results, "results")) as HistoricalMatchResult[]);
  parsed = { ...parsed, dataset };

  let statsBombEventMatchesUsed = 0;
  if (paths.statsbomb_events) {
    const eventResult = await addStatsBombEventFiles(parsed.dataset, paths.statsbomb_events);
    parsed = { ...parsed, dataset: eventResult.dataset, warnings: [...parsed.warnings, ...eventResult.warnings] };
    statsBombEventMatchesUsed = eventResult.matchesUsed;
  }

  let academyRows: OracleAcademyHistoricalMatch[] = [];
  if (paths.academy_history) {
    academyRows = academyHistoryFromFile(await readJsonFile(paths.academy_history, "Academy history"));
  }
  const pythonSnapshotInput = paths.python_scraper_snapshots
    ? await readJsonFile(paths.python_scraper_snapshots, "Python scraper snapshot")
    : undefined;
  const report = completeReport(parsed, paths.matches, academyRows, pythonSnapshotInput);
  report.metadata.statsbomb_event_matches_used = statsBombEventMatchesUsed;
  return report;
}

/** Convenience wrapper for a single local source file. */
export async function loadHistoricalBacktestFile(
  filePath: string,
  options: HistoricalLoaderOptions = {},
): Promise<HistoricalLoadResult> {
  return loadHistoricalBacktestFiles({ matches: filePath }, options);
}
