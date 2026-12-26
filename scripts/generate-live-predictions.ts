// Standalone upcoming-fixture predictions through the real lambda and market
// engines. This entry point deliberately does not import the V4 predictor,
// runOracle, or the legacy mw12 prediction script.
//
// The input adapter is shared with upcoming-predictions.ts so fixture identity,
// causal history, field provenance, and the no-synthetic-fallback gates remain
// identical. Importing this file is side-effect free; direct execution writes
// a fresh /tmp JSON report and prints a concise console summary.
//
// Optional odds injection: --odds-file /path/to/snapshot.json reads a schema-v1
// JSON object with provider, retrievedAt, and quotes. Each quote needs an exact
// fixtureId, marketId (or an unambiguous exact market name), selection, and
// bookmaker_odds decimal price. Without this flag the original rank-only mode
// and empty valueBets array are preserved. With it, valueBets contains only
// exact, pre-kickoff, strictly positive-EV quotes; no odds are fetched or made up.
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchOpenfootballFixturesInRange,
  type FixtureLite,
  type MatchSummary,
} from "@/lib/espn";
import { OPENFOOTBALL_CODES, seasonCodes } from "@/lib/data/historical";
import type { CanonicalMatchStats } from "@/lib/data/types";
import type { LambdaSet } from "@/lib/engine/lambdas";
import {
  buildRealLambdas,
  type RealLambdaResult,
} from "@/lib/engine/realLambdas";
import {
  buildRankingContext,
  buildRealMatchContext,
  buildSourceQuality,
  rankByHit,
} from "@/lib/engine/engine";
import {
  MarketEngine,
  expectedPointsGrid,
  pickMaxExpectedPoints,
  scoreOutcome,
  type CorrectScoreGrid,
  type ExpectedPointsCell,
  type ExpectedPointsPick,
} from "@/lib/engine/markets";
import {
  selectTopPicks,
  type SelectionResult,
} from "@/lib/engine/selector";
import type {
  DeepStatsVector,
  LockedMatchObject,
  Market,
} from "@/lib/engine/types";
import {
  parseLiveOddsFile,
  scanLiveValueBets,
  type LiveOddsFile,
  type LiveOddsIssue,
  type LiveValueBet,
  type LiveValueScan,
} from "@/lib/engine/liveValue";
import {
  DEFAULT_CSV_URL,
  LOOKBACK_MATCHES,
  MIN_CAUSAL_MATCHES,
  causalInputs,
  causalReasons,
  diagnose,
  fetchHistory,
  historySourceName,
  identityKey,
  parseHistory,
  summaryFor,
  type HistoryRow,
} from "./upcoming-predictions";

export interface Options {
  league: string;
  from: Date;
  to: Date;
  asOf: Date;
  csvUrl: string;
  jsonOut: string;
  /** Optional timestamped JSON snapshot of direct decimal bookmaker quotes. */
  oddsFile?: string;
}

type ExpectedPointsRank = ExpectedPointsCell & {
  outcome: "H" | "D" | "A";
  scoreline: string;
};

export interface LivePrediction {
  match: LockedMatchObject;
  lambdaSet: LambdaSet;
  deepStats: DeepStatsVector;
  scoreGrid: CorrectScoreGrid;
  /** All built markets, including registry IDs used by exact odds matching. */
  markets: Market[];
  top10: Market[];
  expectedPoints: ExpectedPointsPick | null;
  expectedPointsTop10: ExpectedPointsRank[];
  totalMarkets: number;
  qualifiedMarkets: number;
  confidence: SelectionResult["confidence"] | null;
  rankingNotes: string[];
}

export interface LiveFixtureDiagnosis {
  fixtureId: string;
  kickoff: string;
  home: string;
  away: string;
  state: "eligible" | "skipped";
  reasons: string[];
  historyWindows?: { home: HistoryRow[]; away: HistoryRow[] };
  evidence?: CanonicalMatchStats;
  summary?: MatchSummary;
  prediction?: LivePrediction;
  actionability?: {
    status: "rank-only-model-predictions" | "positive-ev-model-predictions" | "no-positive-ev" | "withheld";
    valueBets: LiveValueBet[];
    settled: false;
    bookmakerOdds: { provider: string; retrievedAt: string; quotes: number } | null;
    reason: string;
  };
}

export interface LiveReport {
  schemaVersion: 1;
  runAt: string;
  asOf: string;
  mode: "dixon-coles-expected-points-rank-only-diagnostics" | "dixon-coles-expected-points-with-bookmaker-ev";
  engine: "buildRealLambdas -> MarketEngine -> selectTopPicks + expectedPointsGrid";
  legacyV4Used: false;
  integerLinePricing: string;
  causalPolicy: string;
  identityPolicy: string;
  sources: {
    fixtures: { provider: string; url: string; season: string; retrievedAt: string; scheduleRows: number };
    history: {
      provider: string;
      url: string;
      retrievedAt: string;
      sha256: string;
      hashBasis: "raw-response-bytes";
      rows: number;
      identityMatchedRows: number;
      excludedIdentityRows: number;
      excluded: Array<{ sourceRow: number; dateKey: string | null; home: string; away: string }>;
    };
    odds?: {
      provider: string;
      retrievedAt: string;
      path: string;
      sha256: string;
      hashBasis: "raw-file-bytes";
      bytes: number;
      quotes: number;
    };
  };
  valueBetPolicy?: string;
  oddsDiagnostics?: Pick<LiveValueScan, "issues" | "nonPositive">;
  window: { from: string; to: string };
  lookbackMatches: number;
  minimumCausalMatches: number;
  databaseWrites: false;
  valueBets: LiveValueBet[];
  settlementPerformed: false;
  diagnostics: LiveFixtureDiagnosis[];
}

function outputPath(value: string): string {
  if (!value.startsWith("/tmp/") || value.split("/").includes("..")) {
    throw new Error(`JSON output must be a fresh explicit /tmp path, received: ${value}`);
  }
  const path = resolve(value);
  if (!path.startsWith("/tmp/") || path === "/tmp") {
    throw new Error(`JSON output must be a fresh explicit /tmp path, received: ${value}`);
  }
  return path;
}

export function parseArgs(argv: string[]): Options {
  const options: Options = {
    league: "eng.1",
    from: new Date(NaN),
    to: new Date(NaN),
    asOf: new Date(NaN),
    csvUrl: DEFAULT_CSV_URL,
    jsonOut: "",
  };
  const suppliedDates = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value = argv[++i];
    if (!value) throw new Error(`Missing value for ${arg}`);
    if (arg === "--from" || arg === "--to" || arg === "--as-of") suppliedDates.add(arg);
    if (arg === "--league") options.league = value;
    else if (arg === "--from") options.from = new Date(value);
    else if (arg === "--to") options.to = new Date(value);
    else if (arg === "--as-of") options.asOf = new Date(value);
    else if (arg === "--csv-url") options.csvUrl = value;
    else if (arg === "--json-out") options.jsonOut = outputPath(value);
    else if (arg === "--odds-file") options.oddsFile = resolve(value);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  if (options.league !== "eng.1") {
    throw new Error("This causal adapter currently supports only --league eng.1");
  }
  for (const flag of ["--from", "--to", "--as-of"] as const) {
    if (!suppliedDates.has(flag)) {
      throw new Error(`${flag} is required; no dates are defaulted for a causal run`);
    }
  }
  for (const [name, date] of [["--from", options.from], ["--to", options.to], ["--as-of", options.asOf]] as const) {
    if (!Number.isFinite(date.getTime())) throw new Error(`${name} must be a valid ISO date`);
  }
  if (options.to < options.from) throw new Error("--to must not precede --from");
  const csv = new URL(options.csvUrl);
  if (csv.hostname !== "api.github.com" || !csv.pathname.startsWith("/repos/")) {
    throw new Error("--csv-url must be a GitHub API contents URL");
  }
  if (!options.jsonOut) throw new Error("Specify --json-out with a fresh /tmp path");
  return options;
}

async function readOddsFile(path: string, asOf: Date, evaluationAt: Date): Promise<LiveOddsFile> {
  const bytes = await readFile(path);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return parseLiveOddsFile(bytes, asOf, evaluationAt, sha256);
}

function actionability(
  ranked: boolean,
  valueBets: LiveValueBet[] = [],
  odds: LiveOddsFile | null = null,
): LiveFixtureDiagnosis["actionability"] {
  const hasValueBets = odds !== null && valueBets.length > 0;
  const status = hasValueBets
    ? "positive-ev-model-predictions"
    : !ranked
      ? "withheld"
      : odds
        ? "no-positive-ev"
        : "rank-only-model-predictions";
  const reason = hasValueBets
    ? "Only exact, pre-kickoff bookmaker quotes with bookmaker_odds > fairOdds and positive unrounded EV are listed; no settlement or database writes."
    : !ranked
      ? "No source-qualified ranked prediction survived the evidence gates."
      : odds
        ? "Direct odds were supplied, but no exact quote passed both positive-EV gates; no value bet is inferred."
        : "Model rankings and Dixon–Coles/EP scorelines only; no validated bookmaker quote, value bet, or settlement.";
  return {
    status,
    valueBets,
    settled: false,
    bookmakerOdds: odds
      ? {
          provider: odds.snapshot.provider,
          retrievedAt: odds.snapshot.retrievedAt,
          quotes: odds.snapshot.quotes.length,
        }
      : null,
    reason,
  };
}

function expectedPointsRank(grid: CorrectScoreGrid): ExpectedPointsRank[] {
  return expectedPointsGrid(grid.cells, grid.outcome).map((cell) => ({
    ...cell,
    outcome: scoreOutcome(cell.homeGoals, cell.awayGoals),
    scoreline: `${cell.homeGoals}-${cell.awayGoals}`,
  }));
}

/** Generate predictions without writing files or invoking any V4 code. */
export async function generateLivePredictions(options: Options): Promise<LiveReport> {
  const startedAt = new Date();
  if (options.asOf.getTime() > startedAt.getTime()) {
    throw new Error("--as-of must not be later than the actual evaluation time");
  }
  // Read and validate odds before any network request. A malformed or future
  // snapshot fails the whole run instead of silently producing rank-only picks.
  const odds = options.oddsFile
    ? await readOddsFile(options.oddsFile, options.asOf, startedAt)
    : null;
  const fetchedAt = startedAt.toISOString();
  const season = seasonCodes(startedAt, 1)[0];
  const code = OPENFOOTBALL_CODES[options.league];
  if (!code) throw new Error(`No OpenFootball mapping for ${options.league}`);
  const repo = (process.env.HISTORICAL_OPENFOOTBALL_REPO ?? "openfootball/football.json")
    .replace(/^\/+|\/+$/g, "");
  const fixtureUrl = `https://api.github.com/repos/${repo}/contents/${season}/${code}.json`;
  const seasonStart = Number(season.slice(0, 4));
  if (!Number.isInteger(seasonStart)) throw new Error(`Invalid season code: ${season}`);

  const [seasonFixtures, historyFile] = await Promise.all([
    // Fetch the full season once so historical rows can be identity-checked
    // against the same schedule used for the upcoming fixtures.
    fetchOpenfootballFixturesInRange(
      options.league,
      new Date(Date.UTC(seasonStart, 6, 1)),
      new Date(Date.UTC(seasonStart + 1, 5, 30)),
    ),
    fetchHistory(options.csvUrl),
  ]);
  const evaluationAt = new Date();
  if (options.asOf.getTime() > evaluationAt.getTime()) {
    throw new Error("--as-of must not be later than the actual evaluation time");
  }
  if (seasonFixtures.length === 0) {
    throw new Error("No schedule rows returned; refusing to emit predictions");
  }
  const fixtures = seasonFixtures.filter((fixture) => {
    const kickoff = Date.parse(fixture.date);
    return kickoff >= options.from.getTime() && kickoff <= options.to.getTime();
  });
  if (fixtures.length === 0) throw new Error("No fixtures in the requested window");

  const scheduleIdentities = new Set(seasonFixtures.map((fixture) =>
    identityKey(fixture.date.slice(0, 10), fixture.home.name, fixture.away.name),
  ));
  const rawHistory = parseHistory(historyFile.text);
  const history = rawHistory.filter((row) =>
    row.dateKey !== null && scheduleIdentities.has(identityKey(row.dateKey, row.home, row.away)),
  );
  const excludedIdentityRows = rawHistory.filter((row) =>
    row.dateKey === null || !scheduleIdentities.has(identityKey(row.dateKey, row.home, row.away)),
  );
  if (history.length === 0) {
    throw new Error("No CSV rows have an exact schedule identity match");
  }
  const source = historySourceName(options.csvUrl);
  const diagnostics: LiveFixtureDiagnosis[] = [];
  const valueBets: LiveValueBet[] = [];
  const oddsIssues: LiveOddsIssue[] = [];
  const oddsNonPositive: LiveValueScan["nonPositive"] = [];

  for (const fixture of fixtures) {
    const gate = diagnose(fixture, options.asOf, evaluationAt);
    if (gate.state === "skipped") {
      diagnostics.push({
        fixtureId: fixture.id,
        kickoff: fixture.date,
        home: fixture.home.name,
        away: fixture.away.name,
        ...gate,
        actionability: actionability(false, [], odds),
      });
      continue;
    }

    const causal = causalInputs(fixture, history, fetchedAt, source, options.asOf);
    if (!causal) {
      diagnostics.push({
        fixtureId: fixture.id,
        kickoff: fixture.date,
        home: fixture.home.name,
        away: fixture.away.name,
        state: "skipped",
        reasons: ["causal inputs unavailable"],
        actionability: actionability(false, [], odds),
      });
      continue;
    }
    const reasons = [...causalReasons(causal.home, "home"), ...causalReasons(causal.away, "away")];
    if (reasons.length > 0) {
      diagnostics.push({
        fixtureId: fixture.id,
        kickoff: fixture.date,
        home: fixture.home.name,
        away: fixture.away.name,
        state: "skipped",
        reasons,
        historyWindows: { home: causal.home.rows, away: causal.away.rows },
        evidence: causal.stats,
        actionability: actionability(false, [], odds),
      });
      continue;
    }

    const summary = summaryFor(fixture, causal.home.rows, causal.away.rows, source);
    const real: RealLambdaResult = buildRealLambdas(fixture, summary, undefined, causal.stats);
    const provenance = real.deepStats.provenance;
    if (provenance) {
      provenance.statsLookup = causal.inputs.statsLookup;
      provenance.teamProfileLookup = causal.inputs.teamProfileLookup;
    }
    if (provenance?.advancedEvidence.qualified !== true || !provenance.hasUsableEvidence) {
      diagnostics.push({
        fixtureId: fixture.id,
        kickoff: fixture.date,
        home: fixture.home.name,
        away: fixture.away.name,
        state: "skipped",
        reasons: ["advanced evidence did not qualify for ranked predictions"],
        historyWindows: { home: causal.home.rows, away: causal.away.rows },
        evidence: causal.stats,
        summary,
        actionability: actionability(false, [], odds),
      });
      continue;
    }

    const match = buildRealMatchContext(fixture, summary, real.completeness, real.deepStats);
    const marketEngine = new MarketEngine(match, real.lam);
    const markets = marketEngine.buildAll();
    const scoreGrid = marketEngine.correctScoreGrid();
    const qualified = markets.filter((market) => !market.rejected);
    const valueScan = odds
      ? scanLiveValueBets(
          odds.snapshot,
          {
            fixtureId: fixture.id,
            kickoff: fixture.date,
            home: fixture.home.name,
            away: fixture.away.name,
          },
          markets,
          options.asOf,
          evaluationAt,
        )
      : null;
    const fixtureValueBets = valueScan?.bets ?? [];
    valueBets.push(...fixtureValueBets);
    if (valueScan) {
      oddsIssues.push(...valueScan.issues);
      oddsNonPositive.push(...valueScan.nonPositive);
    }
    const rankOrder = rankByHit(qualified, qualified.length);
    const confidenceMap: Record<string, number> = {};
    rankOrder.forEach((market, index) => {
      confidenceMap[market.id] = 1 - index / Math.max(1, rankOrder.length - 1);
    });
    const selection = selectTopPicks(
      qualified,
      real.lam,
      match.homeTeam,
      match.awayTeam,
      confidenceMap,
      {
        stats: causal.stats,
        context: buildRankingContext(fixture, summary),
        sourceQuality: buildSourceQuality(summary, causal.stats, undefined),
        rankingMode: "B",
        lambdaUncertainty: real.uncertainty,
      },
    );
    const expectedPoints = pickMaxExpectedPoints(scoreGrid.cells, scoreGrid.outcome);
    const prediction: LivePrediction = {
      match,
      lambdaSet: real.lam,
      deepStats: real.deepStats,
      scoreGrid,
      markets,
      top10: selection.top10,
      expectedPoints,
      expectedPointsTop10: expectedPointsRank(scoreGrid).slice(0, 10),
      totalMarkets: markets.length,
      qualifiedMarkets: qualified.length,
      confidence: selection.confidence ?? null,
      rankingNotes: selection.rankingNotes ?? [],
    };
    const ranked = prediction.top10.length > 0;
    diagnostics.push({
      fixtureId: fixture.id,
      kickoff: fixture.date,
      home: fixture.home.name,
      away: fixture.away.name,
      state: "eligible",
      reasons: [],
      historyWindows: { home: causal.home.rows, away: causal.away.rows },
      evidence: causal.stats,
      summary,
      prediction,
      actionability: actionability(ranked, fixtureValueBets, odds),
    });
  }

  if (odds) {
    // Quotes for fixtures outside the requested window or rejected by a causal
    // gate are audited too; they can never become bets by association.
    const pricedFixtureIds = new Set(
      diagnostics.filter((row) => row.prediction !== undefined).map((row) => row.fixtureId),
    );
    for (const quote of odds.snapshot.quotes) {
      if (pricedFixtureIds.has(quote.fixtureId)) continue;
      oddsIssues.push({
        fixtureId: quote.fixtureId,
        ...(quote.marketId ? { marketId: quote.marketId } : {}),
        ...(quote.market ? { market: quote.market } : {}),
        selection: quote.selection,
        bookmaker: quote.bookmaker,
        reason: "fixture did not produce an eligible causal prediction in this run",
      });
    }
  }

  return {
    schemaVersion: 1,
    runAt: evaluationAt.toISOString(),
    asOf: options.asOf.toISOString(),
    mode: odds
      ? "dixon-coles-expected-points-with-bookmaker-ev"
      : "dixon-coles-expected-points-rank-only-diagnostics",
    engine: "buildRealLambdas -> MarketEngine -> selectTopPicks + expectedPointsGrid",
    legacyV4Used: false,
    integerLinePricing: "Uses the corrected MarketEngine pricing; no custom or legacy probability calculation",
    causalPolicy: "Only identity-matched completed CSV rows before both the as-of cutoff and target kickoff are used; same-cutoff-day rows are excluded.",
    identityPolicy: "CSV rows require an exact UTC date and normalized home/away pair match to OpenFootball; unmatched rows are excluded and listed.",
    valueBetPolicy: odds
      ? "A value bet requires an exact fixture and MarketEngine market/selection match, a named bookmaker decimal quote strictly before kickoff and --as-of, bookmaker_odds > the engine fairOdds, and unrounded engine p * bookmaker_odds - 1 > 0 (with the published hitRate as fallback). No fuzzy matching, synthetic odds, settlement, or database writes."
      : undefined,
    sources: {
      fixtures: { provider: repo, url: fixtureUrl, season, retrievedAt: fetchedAt, scheduleRows: seasonFixtures.length },
      history: {
        provider: source,
        url: options.csvUrl,
        retrievedAt: fetchedAt,
        sha256: historyFile.sha256,
        hashBasis: "raw-response-bytes",
        rows: rawHistory.length,
        identityMatchedRows: history.length,
        excludedIdentityRows: excludedIdentityRows.length,
        excluded: excludedIdentityRows.map((row) => ({
          sourceRow: row.sourceRow,
          dateKey: row.dateKey,
          home: row.home,
          away: row.away,
        })),
      },
      ...(odds ? {
        odds: {
          provider: odds.snapshot.provider,
          retrievedAt: odds.snapshot.retrievedAt,
          path: options.oddsFile!,
          sha256: odds.sha256,
          hashBasis: "raw-file-bytes" as const,
          bytes: odds.bytes,
          quotes: odds.snapshot.quotes.length,
        },
      } : {}),
    },
    window: { from: options.from.toISOString(), to: options.to.toISOString() },
    lookbackMatches: LOOKBACK_MATCHES,
    minimumCausalMatches: MIN_CAUSAL_MATCHES,
    databaseWrites: false,
    valueBets,
    oddsDiagnostics: odds
      ? { issues: oddsIssues, nonPositive: oddsNonPositive }
      : undefined,
    settlementPerformed: false,
    diagnostics,
  };
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv.slice(2));
  const report = await generateLivePredictions(options);
  await writeFile(options.jsonOut, JSON.stringify(report, null, 2) + "\n", { flag: "wx" });
  for (const row of report.diagnostics) {
    const prediction = row.prediction;
    console.log(
      `${row.home} vs ${row.away} [${row.state}]` +
      (prediction?.expectedPoints
        ? ` | EP ${prediction.expectedPoints.scoreline} (${prediction.expectedPoints.outcome}) ` +
          `EP=${prediction.expectedPoints.ep.toFixed(3)}`
        : " | predictions withheld") +
      (prediction?.top10[0]
        ? ` | top market: ${prediction.top10[0].name} ${prediction.top10[0].selection} ` +
          `(${prediction.top10[0].hitRate.toFixed(3)})`
        : ""),
    );
  }
  for (const bet of report.valueBets) {
    console.log(
      `VALUE ${bet.home} vs ${bet.away} | ${bet.market} ${bet.selection} ` +
      `| bookmaker_odds=${bet.bookmaker_odds.toFixed(2)} fairOdds=${bet.fairOdds.toFixed(2)} ` +
      `| EV=${(bet.expected_value_percent).toFixed(2)}% | ${bet.bookmaker}`,
    );
  }
  console.log(JSON.stringify({
    jsonOut: options.jsonOut,
    fixtures: report.diagnostics.length,
    eligible: report.diagnostics.filter((row) => row.state === "eligible").length,
    rankedFixtures: report.diagnostics.filter((row) => (row.prediction?.top10.length ?? 0) > 0).length,
    modelPicks: report.diagnostics.reduce((sum, row) => sum + (row.prediction?.top10.length ?? 0), 0),
    expectedPointsPicks: report.diagnostics.filter((row) => row.prediction?.expectedPoints).length,
    valueBets: report.valueBets.length,
    settlementPerformed: false,
    databaseWrites: false,
    legacyV4Used: false,
    mode: report.mode,
  }, null, 2));
}

const isDirectRun = process.argv[1] !== undefined &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
