#!/usr/bin/env tsx
/**
 * Functional proof for the legacy Oracle acceptance path.
 *
 * This script deliberately emits JSON only after all evidence comes from live
 * providers: a current Tier-1 pre-match fixture, a deep-chain canonical stat
 * field (FBref / Understat / StatsBomb), and a matching real Bzzoiro or The
 * Odds API quote with edge and capped Kelly. It never manufactures a fixture,
 * stat, price, edge, or Kelly value. If any prerequisite is unavailable, it
 * exits non-zero and prints a reason instead of printing a proof payload.
 *
 * Usage (in an environment with the app's upstream providers reachable):
 *   npx tsx scripts/verify-legacy-oracle.ts [--league eng.1] [--date YYYY-MM-DD] [--days 14]
 *
 * Loads `.env.local` and `.env` if present. Configure BZOOIRO_KEY and
 * THE_ODDS_API_KEY (preferred) or ODDS_API_KEY (legacy alias) for odds data.
 */

import dotenv from "dotenv";

dotenv.config({ path: ".env.local" });
dotenv.config({ path: ".env" });

const TIER_ONE_LEAGUES = ["eng.1", "esp.1", "ger.1", "ita.1", "fra.1"] as const;
const DEEP_STAT_SOURCES = new Set(["FBref", "Understat"]);
const REAL_ODDS_PROVIDERS = new Set(["Bzzoiro", "The Odds API"]);
const MAX_KELLY_FRACTION = 0.25;

interface CliOptions {
  league: string | null;
  date: string | null;
  days: number;
}

function parseArgs(argv: string[]): CliOptions {
  const options: CliOptions = { league: null, date: null, days: 14 };
  for (let i = 2; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--league") options.league = argv[++i] ?? null;
    else if (arg === "--date") options.date = argv[++i] ?? null;
    else if (arg === "--days") options.days = Number(argv[++i] ?? 14);
  }
  if (!Number.isInteger(options.days) || options.days < 0 || options.days > 30) {
    throw new Error("--days must be an integer from 0 to 30");
  }
  if (options.date && !/^\d{4}-\d{2}-\d{2}$/.test(options.date)) {
    throw new Error("--date must be YYYY-MM-DD");
  }
  return options;
}

function scoreboardDate(date: Date): string {
  return date.toISOString().slice(0, 10).replace(/-/g, "");
}

async function findUpcomingTierOneFixture(options: CliOptions) {
  const { fetchScoreboard } = await import("../src/lib/espn");
  const { homeFeedTier } = await import("../src/lib/homeFeedPriority");
  const leagues = options.league ? [options.league] : [...TIER_ONE_LEAGUES];

  for (const league of leagues) {
    if (homeFeedTier(league) !== 1) {
      throw new Error(`League ${league} is not Tier 1 in the app's Home feed classification`);
    }
  }

  const start = options.date ? new Date(`${options.date}T00:00:00Z`) : new Date();
  const endOffset = options.date ? 0 : options.days;
  const now = Date.now();
  for (let offset = 0; offset <= endOffset; offset++) {
    const day = new Date(start);
    day.setUTCDate(day.getUTCDate() + offset);
    const date = scoreboardDate(day);
    const boards = await Promise.all(leagues.map((league) => fetchScoreboard(league, date)));
    const fixtures = boards
      .flat()
      .filter((fixture) =>
        fixture.state === "pre" &&
        Number.isFinite(Date.parse(fixture.date)) &&
        Date.parse(fixture.date) > now &&
        homeFeedTier(fixture.leagueSlug) === 1,
      )
      .sort((a, b) => Date.parse(a.date) - Date.parse(b.date));
    if (fixtures.length) return fixtures[0]!;
  }
  return null;
}

function statSourceNames(fieldSources: {
  home?: Record<string, string | undefined>;
  away?: Record<string, string | undefined>;
} | undefined): string[] {
  return [...new Set([
    ...Object.values(fieldSources?.home ?? {}),
    ...Object.values(fieldSources?.away ?? {}),
  ].filter((source): source is string => typeof source === "string"))];
}

async function main(): Promise<void> {
  const options = parseArgs(process.argv);
  const fixture = await findUpcomingTierOneFixture(options);
  if (!fixture) {
    throw new Error("No live upcoming Tier-1 pre-match fixture was returned by the fixture provider in the requested window");
  }

  const { runOracleWithStandings } = await import("../src/lib/engine/oracle");
  const { REGISTERED_SOURCES } = await import("../src/lib/data/sources");
  const result = await runOracleWithStandings(fixture, { rankingMode: "B" });
  if (!result) throw new Error("The legacy Oracle marked the live fixture unplayable; no proof payload was generated");
  if (fixture.state !== "pre" || Date.parse(fixture.date) <= Date.now()) {
    throw new Error("The selected fixture is no longer an upcoming pre-match fixture");
  }

  const chain = result.statsSourcePriority ?? [];
  if (chain.length !== 34 || chain.join(",") !== REGISTERED_SOURCES.join(",")) {
    throw new Error(`Legacy Oracle did not expose the canonical 34-source order (received ${chain.length} entries)`);
  }

  const statsProviders = statSourceNames(result.fieldSources);
  const deepProvider = statsProviders.find((source) => DEEP_STAT_SOURCES.has(source));
  if (!deepProvider) {
    throw new Error(`No deep-source field attribution was returned; fieldSources providers were: ${statsProviders.join(", ") || "none"}`);
  }

  const pricedMarket = result.markets
    .filter((market) =>
      market.marketOddsSource != null &&
      REAL_ODDS_PROVIDERS.has(market.marketOddsSource) &&
      Number.isFinite(market.marketOdds) &&
      market.marketOdds! > 1 &&
      Number.isFinite(market.valueEdge) &&
      Number.isFinite(market.kelly) &&
      market.kelly! > 0 &&
      market.kelly! <= MAX_KELLY_FRACTION,
    )
    .sort((a, b) => (b.valueEdge ?? Number.NEGATIVE_INFINITY) - (a.valueEdge ?? Number.NEGATIVE_INFINITY))[0];
  if (!pricedMarket) {
    throw new Error("No real Bzzoiro/The Odds API quote matched a legacy Oracle market with finite edge and capped Kelly");
  }
  if ((pricedMarket.valueEdge ?? 0) <= 0) {
    throw new Error("A real quoted market was found, but none of the verified priced markets had positive value edge");
  }

  const payload = {
    verifiedAt: new Date().toISOString(),
    fixture: {
      id: fixture.id,
      leagueSlug: fixture.leagueSlug,
      leagueName: fixture.leagueName,
      homeFeedTier: 1,
      state: fixture.state,
      kickoff: fixture.date,
      homeTeam: fixture.home.name,
      awayTeam: fixture.away.name,
    },
    evidence: {
      deepStatProvider: deepProvider,
      deepStatFields: Object.entries({
        home: result.fieldSources?.home ?? {},
        away: result.fieldSources?.away ?? {},
      }).flatMap(([side, fields]) => Object.entries(fields)
        .filter(([, source]) => source === deepProvider)
        .map(([field]) => `${side}.${field}`)),
      oddsProvider: pricedMarket.marketOddsSource,
      bookmaker: pricedMarket.marketOddsBookmaker ?? null,
      marketName: pricedMarket.name,
      selection: pricedMarket.selection,
      decimalOdds: pricedMarket.marketOdds,
      valueEdge: pricedMarket.valueEdge,
      kellyFraction: pricedMarket.kelly,
      kellyCap: MAX_KELLY_FRACTION,
    },
    // The complete live legacy Oracle result, including fieldSources,
    // statsSourcePriority, per-provider attempts, market prices, edges, and Kelly.
    oracle: result,
  };
  console.log(JSON.stringify(payload, null, 2));
}

main().catch((error) => {
  console.error(`[verify-legacy-oracle] ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
