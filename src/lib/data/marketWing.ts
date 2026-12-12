import type { FixtureLite } from "../espn";

export type MarketWingSourceName = "Oddsmagnet" | "MoviOdds";
export type MarketWingOddsFormat = "decimal" | "american";
export type MarketWingDirection = "shortening" | "drifting" | "stable";

export interface MarketWingBettingSplit {
  /** Percentage of reported tickets/bets on this outcome, 0..100. */
  ticketsPct: number | null;
  /** Percentage of reported money/handle on this outcome, 0..100. */
  moneyPct: number | null;
  /** Money share minus ticket share in percentage points. */
  moneyTicketDeltaPct: number | null;
}

export interface MarketWingQuote {
  source: MarketWingSourceName;
  bookmaker: string | null;
  /** Normalized market key accepted by the engine's real-quote matcher. */
  marketLabel: string;
  /** Normalized side/outcome (Home, Draw, Away, Over, Under, Yes, No, etc.). */
  selection: string;
  line: number | null;
  openingOdds: number | null;
  currentOdds: number | null;
  oddsFormat: MarketWingOddsFormat;
  openingDecimal: number | null;
  currentDecimal: number | null;
  /** Positive values indicate the decimal price shortened from open to current. */
  oddsDropPct: number | null;
  /** Current implied probability minus opening implied probability, in points. */
  impliedProbabilityDeltaPct: number | null;
  direction: MarketWingDirection | null;
  /** Source-reported period or timestamps; null means a six-hour window is unverified. */
  movementWindowHours: number | null;
  openingAt: string | null;
  updatedAt: string | null;
  bettingSplit: MarketWingBettingSplit | null;
}

export interface MarketWingAttempt {
  source: MarketWingSourceName;
  status: "used" | "no-data" | "skipped" | "error";
  detail: string;
}

export interface MarketWingResult {
  quotes: MarketWingQuote[];
  bettingSplits: Array<{
    source: MarketWingSourceName;
    marketLabel: string;
    selection: string;
    split: MarketWingBettingSplit;
  }>;
  attempts: MarketWingAttempt[];
}

export interface MarketWingProviderConfig {
  /** Provider's authorized HTTPS odds endpoint. Endpoint is called with fixture query fields. */
  endpoint?: string;
  apiKey?: string;
  /** Defaults to Authorization: Bearer <key>; set to x-api-key for providers using that header. */
  authHeader?: string;
}

export interface MarketWingFetchOptions {
  oddsmagnet?: MarketWingProviderConfig;
  moviodds?: MarketWingProviderConfig;
  /** Injectable HTTP boundary; production uses global fetch. */
  fetcher?: typeof fetch;
  now?: () => number;
  timeout_ms?: number;
}

export interface BettingSplitInput {
  tickets_pct?: number | null;
  money_pct?: number | null;
  ticket_count?: number | null;
  total_tickets?: number | null;
  money_handle?: number | null;
  total_handle?: number | null;
}

const MAX_MARKET_WING_TIMEOUT_MS = 15_000;
const DEFAULT_MARKET_WING_TIMEOUT_MS = 15_000;
const STABLE_ODDS_MOVE_THRESHOLD_PCT = 0.01;

const FIELD_ALIASES: Record<string, string[]> = {
  market: ["market", "market_name", "marketName", "market_label", "marketLabel", "type", "key"],
  selection: ["selection", "outcome", "side", "participant", "label", "name"],
  opening: ["opening_odds", "openingOdds", "open_odds", "openOdds", "opening", "open", "price_open", "priceOpen"],
  current: ["current_odds", "currentOdds", "latest_odds", "latestOdds", "current", "latest", "odds", "price"],
  oddsFormat: ["odds_format", "oddsFormat", "format"],
  line: ["line", "point", "handicap", "total"],
  bookmaker: ["bookmaker", "sportsbook", "book"],
  splits: ["betting_splits", "bettingSplits", "bet_splits", "betSplits", "splits"],
  openingAt: ["opening_at", "openingAt", "open_time", "openTime"],
  updatedAt: ["updated_at", "updatedAt", "as_of", "asOf", "timestamp"],
  movementWindow: ["movement_window_hours", "movementWindowHours", "window_hours", "windowHours"],
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function numeric(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function firstValue(record: Record<string, unknown>, keys: readonly string[]): unknown {
  for (const key of keys) {
    if (record[key] !== undefined && record[key] !== null) return record[key];
  }
  return undefined;
}

function finitePercentage(value: unknown): number | null {
  const parsed = numeric(value);
  return parsed !== null && parsed >= 0 && parsed <= 100 ? parsed : null;
}

function ratioPercentage(value: unknown, total: unknown): number | null {
  const amount = numeric(value);
  const denominator = numeric(total);
  if (amount === null || denominator === null || amount < 0 || denominator <= 0 || amount > denominator) {
    return null;
  }
  return amount / denominator * 100;
}

function nestedPercentage(value: unknown): number | null {
  if (isRecord(value)) {
    const pct = firstValue(value, ["percentage", "percent", "pct", "share_pct", "sharePct"]);
    const parsed = finitePercentage(pct);
    if (parsed !== null) return parsed;
    return ratioPercentage(
      firstValue(value, ["count", "value", "amount"]),
      firstValue(value, ["total", "count_total", "countTotal"]),
    );
  }
  return finitePercentage(value);
}

/** Calculate shares only from provider-reported percentages or counts. */
export function calculateBettingSplit(input: BettingSplitInput): MarketWingBettingSplit | null {
  const ticketsPct = finitePercentage(input.tickets_pct) ??
    ratioPercentage(input.ticket_count, input.total_tickets);
  const moneyPct = finitePercentage(input.money_pct) ??
    ratioPercentage(input.money_handle, input.total_handle);
  if (ticketsPct === null && moneyPct === null) return null;
  return {
    ticketsPct,
    moneyPct,
    moneyTicketDeltaPct: ticketsPct !== null && moneyPct !== null
      ? moneyPct - ticketsPct
      : null,
  };
}

export function americanOddsToDecimal(value: number): number | null {
  if (!Number.isFinite(value) || value === 0) return null;
  const decimal = value > 0 ? 1 + value / 100 : 1 + 100 / Math.abs(value);
  return Number.isFinite(decimal) && decimal > 1 ? decimal : null;
}

function formatFor(explicitValue: unknown, sampleOdds: unknown): MarketWingOddsFormat {
  const explicit = nonEmptyString(explicitValue)?.toLowerCase();
  if (explicit === "american" || explicit === "us" || explicit === "moneyline") return "american";
  if (explicit === "decimal" || explicit === "eu" || explicit === "european") return "decimal";
  const number = numeric(sampleOdds);
  return number !== null && (number < 0 || number >= 100) ? "american" : "decimal";
}

function toDecimalOdds(value: unknown, format: MarketWingOddsFormat): number | null {
  const parsed = numeric(value);
  if (parsed === null) return null;
  if (format === "american") return americanOddsToDecimal(parsed);
  return parsed > 1 ? parsed : null;
}

export interface OddsMovementCalculation {
  openingDecimal: number;
  currentDecimal: number;
  oddsDropPct: number;
  impliedProbabilityDeltaPct: number;
  direction: MarketWingDirection;
}

/** Signed open-to-current odds movement, calculated in decimal-price space. */
export function calculateOddsMovement(
  openingOdds: number,
  currentOdds: number,
  format: MarketWingOddsFormat,
): OddsMovementCalculation | null {
  const openingDecimal = toDecimalOdds(openingOdds, format);
  const currentDecimal = toDecimalOdds(currentOdds, format);
  if (openingDecimal === null || currentDecimal === null) return null;

  const oddsDropPct = (openingDecimal - currentDecimal) / openingDecimal * 100;
  const impliedProbabilityDeltaPct = (1 / currentDecimal - 1 / openingDecimal) * 100;
  const direction: MarketWingDirection = Math.abs(oddsDropPct) <= STABLE_ODDS_MOVE_THRESHOLD_PCT
    ? "stable"
    : currentDecimal < openingDecimal ? "shortening" : "drifting";
  return {
    openingDecimal,
    currentDecimal,
    oddsDropPct,
    impliedProbabilityDeltaPct,
    direction,
  };
}

function normalizeMarketLabel(raw: string): string {
  const compact = raw.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (["h2h", "1x2", "moneyline", "matchresult", "matchwinner", "fulltime"]
    .some((token) => compact.includes(token))) return "h2h";
  if (compact.includes("btts") || compact.includes("bothteamstoscore")) return "btts";
  if (compact.includes("doublechance")) return "double_chance";
  if (compact.includes("drawnobet") || compact === "dnb") return "draw_no_bet";
  if (compact.includes("corner")) return "corners";
  if (compact.includes("total") || compact.includes("overunder") || compact === "ou") return "totals";
  return raw.trim();
}

function normalizeSelection(raw: string, market: string, fixture: FixtureLite): string {
  const lower = raw.trim().toLowerCase();
  const compact = lower.replace(/[^a-z0-9]/g, "");
  if (market === "h2h" || market === "draw_no_bet" || market === "double_chance") {
    if (["1", "home", "homewin"].includes(compact) || sameTeam(lower, fixture.home.name)) return "Home";
    if (["x", "draw", "tie"].includes(compact)) return "Draw";
    if (["2", "away", "awaywin"].includes(compact) || sameTeam(lower, fixture.away.name)) return "Away";
    if (["1x", "homedraw", "homeordraw"].includes(compact)) return "1X";
    if (["x2", "drawaway", "draworaway"].includes(compact)) return "X2";
    if (["12", "homeaway", "homeoraway"].includes(compact)) return "12";
  }
  if (market === "btts") {
    if (["yes", "true"].includes(compact)) return "Yes";
    if (["no", "false"].includes(compact)) return "No";
  }
  if (/^over\b|^o\b/.test(lower)) return "Over";
  if (/^under\b|^u\b/.test(lower)) return "Under";
  return raw.trim();
}

function sameTeam(first: string, second: string): boolean {
  const normalize = (value: string) => value.toLowerCase().normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\b(fc|cf|afc|sc|club)\b/g, " ")
    .replace(/[^a-z0-9]/g, "");
  const a = normalize(first);
  const b = normalize(second);
  return a.length > 2 && (a === b || a.includes(b) || b.includes(a));
}

function rowArray(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter(isRecord);
  if (isRecord(value)) {
    return Object.entries(value).flatMap(([key, entry]) => isRecord(entry)
      ? [{ market: key, ...entry }]
      : []);
  }
  return [];
}

function matchEventRecord(payload: Record<string, unknown>, fixture: FixtureLite): Record<string, unknown> {
  for (const key of ["event", "fixture", "match"]) {
    if (isRecord(payload[key])) return payload[key] as Record<string, unknown>;
  }
  for (const key of ["events", "fixtures", "matches"] as const) {
    const candidates = rowArray(payload[key]);
    if (candidates.length === 1) return candidates[0];
    const match = candidates.find((candidate) => {
      const home = nonEmptyString(firstValue(candidate, ["home", "home_team", "homeTeam", "home_name", "homeName"]));
      const away = nonEmptyString(firstValue(candidate, ["away", "away_team", "awayTeam", "away_name", "awayName"]));
      return home !== null && away !== null && sameTeam(home, fixture.home.name) && sameTeam(away, fixture.away.name);
    });
    if (match) return match;
  }
  return payload;
}

function marketRowsFrom(payload: Record<string, unknown>, fixture: FixtureLite): Record<string, unknown>[] {
  const rootData = isRecord(payload.data) ? payload.data : payload;
  const event = matchEventRecord(rootData, fixture);
  for (const owner of [event, rootData, payload]) {
    for (const key of ["markets", "odds", "lines", "prices"] as const) {
      const rows = rowArray(owner[key]);
      if (rows.length > 0) return rows;
    }
  }
  return [];
}

function splitInput(value: unknown): BettingSplitInput {
  if (!isRecord(value)) return {};
  const ticketObj = firstValue(value, ["tickets", "ticket", "bets"]);
  const moneyObj = firstValue(value, ["money", "handle", "wagers"]);
  const ticketPct = nestedPercentage(firstValue(value, [
    "tickets_pct", "ticket_pct", "ticketsPct", "ticketPct", "tickets_percentage", "ticket_percentage",
  ])) ?? nestedPercentage(ticketObj);
  const moneyPct = nestedPercentage(firstValue(value, [
    "money_pct", "handle_pct", "moneyPct", "handlePct", "money_percentage", "handle_percentage",
  ])) ?? nestedPercentage(moneyObj);

  const ticketCount = numeric(firstValue(value, ["ticket_count", "tickets_count", "bet_count", "bets_count"])) ??
    (isRecord(ticketObj) ? numeric(firstValue(ticketObj, ["count", "value"])) : null);
  const totalTickets = numeric(firstValue(value, ["total_tickets", "total_ticket_count", "total_bets"])) ??
    (isRecord(ticketObj) ? numeric(firstValue(ticketObj, ["total", "count_total"])) : null);
  const moneyHandle = numeric(firstValue(value, ["money_handle", "handle_amount", "money_amount", "wager_amount"])) ??
    (isRecord(moneyObj) ? numeric(firstValue(moneyObj, ["amount", "value", "count"])) : null);
  const totalHandle = numeric(firstValue(value, ["total_handle", "total_money", "total_wager_amount"])) ??
    (isRecord(moneyObj) ? numeric(firstValue(moneyObj, ["total", "amount_total"])) : null);

  return {
    tickets_pct: ticketPct,
    money_pct: moneyPct,
    ticket_count: ticketCount,
    total_tickets: totalTickets,
    money_handle: moneyHandle,
    total_handle: totalHandle,
  };
}

function normalizeBettingSplit(value: unknown): MarketWingBettingSplit | null {
  return calculateBettingSplit(splitInput(value));
}

function findOutcomeRows(marketRow: Record<string, unknown>): Array<{ row: Record<string, unknown>; inherited: Record<string, unknown> }> {
  const outcomes = firstValue(marketRow, ["outcomes", "selections", "results"]);
  if (Array.isArray(outcomes)) {
    return outcomes.filter(isRecord).map((row) => ({ row, inherited: marketRow }));
  }

  const sides = ["home", "draw", "away", "over", "under", "yes", "no"];
  const nestedSides = sides.flatMap((side) => isRecord(marketRow[side])
    ? [{ row: { selection: side, ...(marketRow[side] as Record<string, unknown>) }, inherited: marketRow }]
    : []);
  if (nestedSides.length > 0) return nestedSides;

  return firstValue(marketRow, FIELD_ALIASES.selection) !== undefined
    ? [{ row: marketRow, inherited: marketRow }]
    : [];
}

function numberFromInherited(
  row: Record<string, unknown>,
  inherited: Record<string, unknown>,
  keys: readonly string[],
): unknown {
  return firstValue(row, keys) ?? firstValue(inherited, keys);
}

function quoteFromRows(
  source: MarketWingSourceName,
  marketRow: Record<string, unknown>,
  outcome: Record<string, unknown>,
  fixture: FixtureLite,
  responseAsOf: string | null,
): MarketWingQuote | null {
  const rawMarket = nonEmptyString(numberFromInherited(marketRow, outcome, FIELD_ALIASES.market)) ??
    nonEmptyString(firstValue(marketRow, FIELD_ALIASES.market));
  if (!rawMarket) return null;
  const marketLabel = normalizeMarketLabel(rawMarket);
  const rawSelection = nonEmptyString(firstValue(outcome, FIELD_ALIASES.selection));
  if (!rawSelection) return null;
  const selection = normalizeSelection(rawSelection, marketLabel, fixture);
  const rawOddsFormat = numberFromInherited(outcome, marketRow, FIELD_ALIASES.oddsFormat);
  const openingRaw = numeric(numberFromInherited(outcome, marketRow, FIELD_ALIASES.opening));
  const currentRaw = numeric(numberFromInherited(outcome, marketRow, FIELD_ALIASES.current));
  if (currentRaw === null) return null;
  const oddsFormat = formatFor(rawOddsFormat, currentRaw ?? openingRaw);
  const openingDecimal = openingRaw === null ? null : toDecimalOdds(openingRaw, oddsFormat);
  const currentDecimal = toDecimalOdds(currentRaw, oddsFormat);
  if (currentDecimal === null) return null;
  const movement = openingRaw === null
    ? null
    : calculateOddsMovement(openingRaw, currentRaw, oddsFormat);
  const rawLine = numeric(numberFromInherited(outcome, marketRow, FIELD_ALIASES.line));
  const parsedSelectionLine = rawSelection.match(/(?:over|under|o\/u|total)\s*(-?\d+(?:\.\d+)?)/i)?.[1];
  const line = rawLine ?? (parsedSelectionLine === undefined ? null : numeric(parsedSelectionLine));
  const splitData = firstValue(outcome, FIELD_ALIASES.splits) ?? firstValue(marketRow, FIELD_ALIASES.splits);
  const splitBySelection = isRecord(splitData)
    ? firstValue(splitData, [rawSelection, selection, selection.toLowerCase()])
    : undefined;
  const bettingSplit = normalizeBettingSplit(splitBySelection ?? splitData);
  const openingAt = nonEmptyString(numberFromInherited(outcome, marketRow, FIELD_ALIASES.openingAt));
  const updatedAt = nonEmptyString(numberFromInherited(outcome, marketRow, FIELD_ALIASES.updatedAt)) ?? responseAsOf;
  const movementWindowHours = numeric(numberFromInherited(outcome, marketRow, FIELD_ALIASES.movementWindow)) ?? null;
  const bookmaker = nonEmptyString(numberFromInherited(outcome, marketRow, FIELD_ALIASES.bookmaker));

  return {
    source,
    bookmaker,
    marketLabel,
    selection,
    line,
    openingOdds: openingRaw,
    currentOdds: currentRaw,
    oddsFormat,
    openingDecimal,
    currentDecimal,
    oddsDropPct: movement?.oddsDropPct ?? null,
    impliedProbabilityDeltaPct: movement?.impliedProbabilityDeltaPct ?? null,
    direction: movement?.direction ?? null,
    movementWindowHours,
    openingAt,
    updatedAt,
    bettingSplit,
  };
}

function normalizeProviderPayload(
  source: MarketWingSourceName,
  payload: unknown,
  fixture: FixtureLite,
): MarketWingQuote[] {
  if (!isRecord(payload)) return [];
  const root = isRecord(payload.data) ? payload.data : payload;
  const asOf = nonEmptyString(firstValue(root, ["as_of", "asOf", "updated_at", "updatedAt", "timestamp"])) ??
    nonEmptyString(firstValue(payload, ["as_of", "asOf", "updated_at", "updatedAt", "timestamp"]));
  const rows = marketRowsFrom(payload, fixture);
  if (rows.length === 0) return [];
  return rows.flatMap((marketRow) => findOutcomeRows(marketRow).flatMap(({ row }) => {
    const quote = quoteFromRows(source, marketRow, row, fixture, asOf);
    return quote ? [quote] : [];
  }));
}

function marketWingConfigFromEnv(): Required<Pick<MarketWingFetchOptions, "oddsmagnet" | "moviodds">> {
  return {
    oddsmagnet: {
      endpoint: process.env.ODDSMAGNET_API_URL,
      apiKey: process.env.ODDSMAGNET_API_KEY,
      authHeader: process.env.ODDSMAGNET_AUTH_HEADER,
    },
    moviodds: {
      endpoint: process.env.MOVIODDS_API_URL,
      apiKey: process.env.MOVIODDS_API_KEY,
      authHeader: process.env.MOVIODDS_AUTH_HEADER,
    },
  };
}

function endpointForFixture(endpoint: string, fixture: FixtureLite): URL | null {
  try {
    const placeholders: Record<string, string> = {
      "{event_id}": fixture.id,
      "{league}": fixture.leagueSlug,
      "{home}": fixture.home.name,
      "{away}": fixture.away.name,
      "{date}": fixture.date.slice(0, 10),
    };
    let expanded = endpoint;
    for (const [placeholder, value] of Object.entries(placeholders)) {
      expanded = expanded.replaceAll(placeholder, encodeURIComponent(value));
    }
    const url = new URL(expanded);
    const localHttp = url.protocol === "http:" && ["localhost", "127.0.0.1", "::1"].includes(url.hostname);
    if (url.protocol !== "https:" && !localHttp) return null;
    for (const [key, value] of Object.entries({
      event_id: fixture.id,
      league: fixture.leagueSlug,
      home: fixture.home.name,
      away: fixture.away.name,
      date: fixture.date.slice(0, 10),
    })) {
      if (!url.searchParams.has(key)) url.searchParams.set(key, value);
    }
    return url;
  } catch {
    return null;
  }
}

async function fetchProvider(
  source: MarketWingSourceName,
  config: MarketWingProviderConfig | undefined,
  fixture: FixtureLite,
  options: Required<Pick<MarketWingFetchOptions, "fetcher" | "now" | "timeout_ms">>,
): Promise<{ quotes: MarketWingQuote[]; attempt: MarketWingAttempt }> {
  const endpoint = config?.endpoint?.trim();
  const apiKey = config?.apiKey?.trim();
  if (!endpoint || !apiKey) {
    return {
      quotes: [],
      attempt: {
        source,
        status: "skipped",
        detail: !endpoint ? "provider endpoint is not configured" : "provider API key is not configured",
      },
    };
  }
  const url = endpointForFixture(endpoint, fixture);
  if (!url) {
    return {
      quotes: [],
      attempt: { source, status: "error", detail: "provider endpoint must be a valid HTTPS URL" },
    };
  }

  const controller = new AbortController();
  const timeoutHandle = setTimeout(() => controller.abort(), options.timeout_ms);
  const headerName = config?.authHeader?.trim() || "Authorization";
  const authValue = headerName.toLowerCase() === "authorization" ? `Bearer ${apiKey}` : apiKey;
  try {
    const response = await options.fetcher(url.toString(), {
      method: "GET",
      headers: {
        Accept: "application/json",
        [headerName]: authValue,
      },
      signal: controller.signal,
      cache: "no-store",
    });
    if (response.status === 403) {
      return {
        quotes: [],
        attempt: { source, status: "error", detail: "provider returned HTTP 403; no retry or access-control circumvention attempted" },
      };
    }
    if (response.status === 401) {
      return { quotes: [], attempt: { source, status: "error", detail: "provider rejected the configured credentials (HTTP 401)" } };
    }
    if (response.status === 404) {
      return { quotes: [], attempt: { source, status: "no-data", detail: "provider returned HTTP 404 for the requested fixture" } };
    }
    if (response.status === 429) {
      return { quotes: [], attempt: { source, status: "error", detail: "provider rate-limited the odds request (HTTP 429)" } };
    }
    if (!response.ok) {
      return { quotes: [], attempt: { source, status: "error", detail: `provider request failed (HTTP ${response.status})` } };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      return { quotes: [], attempt: { source, status: "error", detail: "provider response was not valid JSON" } };
    }
    const quotes = normalizeProviderPayload(source, payload, fixture);
    if (quotes.length === 0) {
      return { quotes, attempt: { source, status: "no-data", detail: "valid JSON returned no matching fixture odds" } };
    }
    const splitCount = quotes.filter((quote) => quote.bettingSplit !== null).length;
    return {
      quotes,
      attempt: {
        source,
        status: "used",
        detail: `received ${quotes.length} market quote(s); ${splitCount} quote(s) include provider-reported betting splits`,
      },
    };
  } catch {
    return {
      quotes: [],
      attempt: {
        source,
        status: "error",
        detail: controller.signal.aborted ? "provider request timed out" : "provider network request failed",
      },
    };
  } finally {
    clearTimeout(timeoutHandle);
  }
}

/** Fetch and normalize both optional Market Wing feeds; all failures are fail-soft. */
export async function fetchMarketWingOdds(
  fixture: FixtureLite,
  options: MarketWingFetchOptions = {},
): Promise<MarketWingResult> {
  const config = {
    ...marketWingConfigFromEnv(),
    ...options,
  };
  const now = options.now ?? Date.now;
  const parsedKickoff = Date.parse(fixture.date);
  if (fixture.state !== "pre" || !Number.isFinite(parsedKickoff) || parsedKickoff <= now()) {
    const detail = "current odds are only requested for future pre-match fixtures";
    const attempts: MarketWingAttempt[] = ["Oddsmagnet", "MoviOdds"].map((source) => ({
      source: source as MarketWingSourceName,
      status: "skipped",
      detail,
    }));
    return { quotes: [], bettingSplits: [], attempts };
  }

  const fetchOptions = {
    fetcher: options.fetcher ?? fetch,
    now,
    timeout_ms: Math.min(Math.max(1, options.timeout_ms ?? DEFAULT_MARKET_WING_TIMEOUT_MS), MAX_MARKET_WING_TIMEOUT_MS),
  };
  const [oddsmagnet, moviodds] = await Promise.all([
    fetchProvider("Oddsmagnet", config.oddsmagnet, fixture, fetchOptions),
    fetchProvider("MoviOdds", config.moviodds, fixture, fetchOptions),
  ]);
  const quotes = [...oddsmagnet.quotes, ...moviodds.quotes];
  const bettingSplits = quotes.flatMap((quote) => quote.bettingSplit
    ? [{
        source: quote.source,
        marketLabel: quote.marketLabel,
        selection: quote.selection,
        split: quote.bettingSplit,
      }]
    : []);
  return {
    quotes,
    bettingSplits,
    attempts: [oddsmagnet.attempt, moviodds.attempt],
  };
}
