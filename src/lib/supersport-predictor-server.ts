// Server-only causal CSV resolver for the SuperSport EP fallback.
//
// The frozen V8 resolver tries its complete market-dependent contract first.
// This module is called only for eligible pre-match rows that need a fallback.
// It never writes a database row and never turns a provider/CSV failure into a
// synthetic prediction.

import {
  fetchOpenfootballFixturesInRange,
  type FixtureLite,
} from "@/lib/espn";
import { OPENFOOTBALL_CODES, seasonCodes } from "@/lib/data/historical";
import {
  DEFAULT_CSV_URL,
  LOOKBACK_MATCHES,
  MIN_CAUSAL_MATCHES,
  causalEpReasons,
  causalInputs,
  diagnose,
  fetchHistory,
  historySourceName,
  identityKey,
  parseHistory,
  summaryFor,
} from "@/lib/backtest/causalCsvAdapter";
import {
  SUPERSPORT_SOURCE,
  superSportCausalValidationReasons,
  superSportCutoffReasons,
  superSportSample,
  type SuperSportFallbackInput,
  type SuperSportProvenance,
} from "@/lib/supersport-predictor";

export interface SuperSportFallbackOptions {
  csvUrl?: string;
  /** Injectable boundaries for deterministic offline tests. */
  fetchHistory?: typeof fetchHistory;
  fetchSchedule?: typeof fetchOpenfootballFixturesInRange;
}

function unavailable(
  fixture: FixtureLite,
  reasons: string[],
  provenance: SuperSportProvenance | null = null,
): SuperSportFallbackInput {
  return {
    kind: SUPERSPORT_SOURCE,
    status: "unavailable",
    fixture,
    summary: null,
    stats: null,
    home: null,
    away: null,
    provenance,
    reason: "fallback_unavailable",
  };
}

function insufficient(
  fixture: FixtureLite,
  causal: NonNullable<ReturnType<typeof causalInputs>>,
  provenance: SuperSportProvenance,
): SuperSportFallbackInput {
  return {
    kind: SUPERSPORT_SOURCE,
    status: "data_insufficient",
    fixture,
    summary: null,
    stats: causal.stats,
    home: causal.home,
    away: causal.away,
    provenance,
    reason: "input_unavailable",
  };
}

function ready(
  fixture: FixtureLite,
  causal: NonNullable<ReturnType<typeof causalInputs>>,
  summary: ReturnType<typeof summaryFor>,
  provenance: SuperSportProvenance,
  scheduleIdentities: readonly string[],
): SuperSportFallbackInput {
  return {
    kind: SUPERSPORT_SOURCE,
    status: "ready",
    fixture,
    summary,
    stats: causal.stats,
    home: causal.home,
    away: causal.away,
    provenance,
    reason: null,
    scheduleIdentities,
  };
}

function fallbackCandidates(
  fixtures: readonly FixtureLite[],
  predictionAt: Date,
): number[] {
  const cutoff = predictionAt.getTime();
  if (!Number.isFinite(cutoff)) return [];
  return fixtures.flatMap((fixture, index) => {
    const kickoff = Date.parse(fixture.date);
    return fixture.leagueSlug === "eng.1" && fixture.state === "pre" &&
      Number.isFinite(kickoff) && kickoff > cutoff ? [index] : [];
  });
}

/**
 * Resolve causal CSV inputs for upcoming EPL rows. The returned array is
 * index-aligned with `fixtures`; null means this adapter does not apply (for
 * example a post-match or non-EPL row), not that a prediction was invented.
 */
export async function resolveSuperSportCsvFallback(
  fixtures: readonly FixtureLite[],
  predictionAt: Date,
  options: SuperSportFallbackOptions = {},
): Promise<(SuperSportFallbackInput | null)[]> {
  const candidates = fallbackCandidates(fixtures, predictionAt);
  const empty = fixtures.map(() => null);
  if (candidates.length === 0) return empty;

  const csvUrl = options.csvUrl ?? DEFAULT_CSV_URL;
  const readHistory = options.fetchHistory ?? fetchHistory;
  const readSchedule = options.fetchSchedule ?? fetchOpenfootballFixturesInRange;
  // The schedule season belongs to the fixtures, not to the request's wall
  // clock. This matters for an explicitly selected past/future matchweek and
  // prevents a current-season schedule from validating a different season.
  const candidateSeasons = new Set(candidates.map((index) => {
    const kickoff = new Date(fixtures[index]!.date);
    return seasonCodes(kickoff, 1)[0];
  }));
  if (candidateSeasons.size !== 1) {
    const reason = "SuperSport fallback requires one schedule season per slate";
    return fixtures.map((fixture, index) => candidates.includes(index)
      ? unavailable(fixture, [reason])
      : null);
  }
  const season = candidateSeasons.values().next().value!;
  const code = OPENFOOTBALL_CODES["eng.1"];
  const seasonStart = Number(season.slice(0, 4));
  const repo = (process.env.HISTORICAL_OPENFOOTBALL_REPO ?? "openfootball/football.json")
    .replace(/^\/+|\/+$/g, "");
  const scheduleUrl = `https://api.github.com/repos/${repo}/contents/${season}/${code}.json`;

  let seasonFixtures: Awaited<ReturnType<typeof fetchOpenfootballFixturesInRange>>;
  let historyFile: Awaited<ReturnType<typeof fetchHistory>>;
  try {
    if (!code || !Number.isInteger(seasonStart)) throw new Error("Invalid EPL schedule season");
    [seasonFixtures, historyFile] = await Promise.all([
      // Validate every CSV row against the full season, not just the target
      // matchweek. This prevents a same-named pair on another date being used.
      readSchedule(
        "eng.1",
        new Date(Date.UTC(seasonStart, 6, 1)),
        new Date(Date.UTC(seasonStart + 1, 5, 30)),
      ),
      readHistory(csvUrl),
    ]);
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return fixtures.map((fixture, index) => candidates.includes(index)
      ? unavailable(fixture, [`SuperSport causal CSV fetch failed: ${reason}`])
      : null);
  }

  const fetchedAt = new Date().toISOString();
  const evaluationAt = new Date();
  const failAll = (reasons: string[]) => fixtures.map((fixture, index) =>
    candidates.includes(index) ? unavailable(fixture, reasons) : null);
  if (seasonFixtures.length === 0) {
    return failAll(["OpenFootball schedule returned no rows; refusing unvalidated SuperSport history"]);
  }

  let rawHistory: ReturnType<typeof parseHistory>;
  try {
    rawHistory = parseHistory(historyFile.text, { requireShots: false });
  } catch (error) {
    return failAll([`SuperSport history CSV is invalid: ${error instanceof Error ? error.message : String(error)}`]);
  }
  const scheduleIdentities = new Set(seasonFixtures.map((fixture) =>
    identityKey(fixture.date.slice(0, 10), fixture.home.name, fixture.away.name),
  ));
  const history = rawHistory.filter((row) =>
    row.dateKey !== null && scheduleIdentities.has(identityKey(row.dateKey, row.home, row.away)),
  );
  if (history.length === 0) {
    return failAll(["No CSV rows have an exact OpenFootball schedule identity match"]);
  }

  const source = historySourceName(csvUrl);
  const excludedIdentityRows = rawHistory.length - history.length;
  return fixtures.map((fixture, index) => {
    if (!candidates.includes(index)) return null;
    const targetIdentity = identityKey(fixture.date.slice(0, 10), fixture.home.name, fixture.away.name);
    if (!scheduleIdentities.has(targetIdentity)) {
      return unavailable(fixture, ["Target fixture does not exactly match the OpenFootball schedule identity"]);
    }

    const gate = diagnose(fixture, predictionAt, evaluationAt);
    if (gate.state === "skipped") {
      // The kickoff passed while providers/CSV were being fetched. Never emit a
      // late scoreline or relabel this as missing historical data.
      return unavailable(fixture, gate.reasons);
    }

    try {
      const causal = causalInputs(fixture, history, fetchedAt, source, predictionAt);
      if (!causal) return unavailable(fixture, ["Causal SuperSport inputs could not be constructed"]);
      const reasons = [
        ...causalEpReasons(causal.home, "home"),
        ...causalEpReasons(causal.away, "away"),
      ];
      const provenance: SuperSportProvenance = {
        source: SUPERSPORT_SOURCE,
        csvSource: source,
        csvUrl,
        csvSha256: historyFile.sha256,
        retrievedAt: fetchedAt,
        scheduleUrl,
        asOf: predictionAt.toISOString(),
        lookbackMatches: LOOKBACK_MATCHES,
        minimumCausalMatches: MIN_CAUSAL_MATCHES,
        historyRows: rawHistory.length,
        identityMatchedRows: history.length,
        excludedIdentityRows,
        reasons,
        home: superSportSample(causal.home),
        away: superSportSample(causal.away),
      };
      if (reasons.length > 0) return insufficient(fixture, causal, provenance);

      const summary = summaryFor(fixture, causal.home.rows, causal.away.rows, source);
      const candidate = ready(fixture, causal, summary, provenance, [...scheduleIdentities]);
      const cutoffReasons = superSportCutoffReasons(candidate, evaluationAt);
      if (cutoffReasons.length > 0) {
        return unavailable(fixture, cutoffReasons, { ...provenance, reasons: cutoffReasons });
      }
      const validationReasons = superSportCausalValidationReasons(candidate, evaluationAt);
      if (validationReasons.length > 0) {
        return insufficient(fixture, causal, { ...provenance, reasons: validationReasons });
      }
      return candidate;
    } catch (error) {
      return unavailable(fixture, [
        `SuperSport causal input construction failed: ${error instanceof Error ? error.message : String(error)}`,
      ]);
    }
  });
}
