import { describe, expect, it } from "vitest";
import type { FixtureLite } from "@/lib/espn";
import {
  DEFAULT_CSV_URL,
  causalInputs,
  historySourceName,
  identityKey,
  parseHistory,
  summaryFor,
} from "@/lib/backtest/causalCsvAdapter";
import {
  SUPERSPORT_CATEGORY,
  SUPERSPORT_SOURCE,
  generateSuperSportPrediction,
  superSportSample,
  type SuperSportFallbackInput,
  type SuperSportProvenance,
} from "@/lib/supersport-predictor";
import { resolveSuperSportCsvFallback } from "@/lib/supersport-predictor-server";
import { generateV8Predictions } from "@/lib/v8-predictor";

const AS_OF = new Date("2026-12-20T12:00:00.000Z");
const EVALUATION_AT = new Date("2026-12-25T12:00:00.000Z");
const TARGET_DATE = "2027-02-20T15:00:00.000Z";
const CSV_SOURCE = historySourceName(DEFAULT_CSV_URL);
const SCHEDULE_URL = "https://api.github.com/repos/openfootball/football.json/contents/2026-27/en.1.json";

function team(name: string): FixtureLite["home"] {
  return { name } as FixtureLite["home"];
}

function fixture(overrides: Partial<FixtureLite> = {}): FixtureLite {
  return {
    id: "target",
    leagueSlug: "eng.1",
    leagueName: "Premier League",
    date: TARGET_DATE,
    state: "pre",
    statusDetail: "Scheduled",
    venue: null,
    neutralSite: false,
    home: team("Arsenal FC"),
    away: team("Chelsea FC"),
    ...overrides,
  };
}

function csv(rowCount = 5, omitXg = false, includeShots = true): string {
  const headers = [
    "Div", "Date", "Time", "HomeTeam", "AwayTeam", "FTHG", "FTAG",
    "HxG", "AxG",
    ...(includeShots ? ["HS", "AS", "HST", "AST"] : []),
    "B365H",
  ];
  const rows = Array.from({ length: rowCount }, (_, index) => {
    const day = String(index + 1).padStart(2, "0");
    return [
      "E0", `${day}/12/2026`, "15:00", "Arsenal", "Chelsea",
      String(index % 3), String(index % 2),
      omitXg ? "" : (1.1 + index * 0.1).toFixed(2),
      (0.9 + index * 0.1).toFixed(2),
      ...(includeShots ? ["12", "10", "5", "4"] : []),
      "2.10",
    ];
  });
  return [headers, ...rows].map((row) => row.join(",")).join("\n");
}

function historySchedule(): FixtureLite[] {
  return Array.from({ length: 5 }, (_, index) => fixture({
    id: `history-${index}`,
    date: `2026-12-${String(index + 1).padStart(2, "0")}T15:00:00.000Z`,
    state: "post",
    statusDetail: "FT",
    home: team("Arsenal"),
    away: team("Chelsea"),
  }));
}

function causalInput(target = fixture(), text = csv()): SuperSportFallbackInput {
  const history = parseHistory(text);
  const causal = causalInputs(target, history, EVALUATION_AT.toISOString(), CSV_SOURCE, AS_OF);
  if (!causal) throw new Error("test causal input could not be built");
  const provenance: SuperSportProvenance = {
    source: SUPERSPORT_SOURCE,
    csvSource: CSV_SOURCE,
    csvUrl: DEFAULT_CSV_URL,
    csvSha256: "test-sha256",
    retrievedAt: EVALUATION_AT.toISOString(),
    scheduleUrl: SCHEDULE_URL,
    asOf: AS_OF.toISOString(),
    lookbackMatches: 10,
    minimumCausalMatches: 5,
    historyRows: history.length,
    identityMatchedRows: history.length,
    excludedIdentityRows: 0,
    reasons: [],
    home: superSportSample(causal.home),
    away: superSportSample(causal.away),
  };
  return {
    kind: SUPERSPORT_SOURCE,
    status: "ready",
    fixture: target,
    summary: summaryFor(target, causal.home.rows, causal.away.rows, CSV_SOURCE),
    stats: causal.stats,
    home: causal.home,
    away: causal.away,
    provenance,
    reason: null,
    scheduleIdentities: history.flatMap((row) =>
      row.dateKey ? [identityKey(row.dateKey, row.home, row.away)] : []),
  };
}

function resolverOptions(text = csv()) {
  const target = fixture();
  return {
    target,
    options: {
      fetchSchedule: async () => [target, ...historySchedule()],
      fetchHistory: async () => ({ text, sha256: "test-sha256" }),
    },
  };
}

describe("SuperSport causal EP contract", () => {
  it("generates a 20-point EP scoreline without odds or betting output", () => {
    const input = causalInput(fixture({
      odds: { homeML: -120, drawML: 100, awayML: 140, provider: "must-be-ignored" },
    }));
    const result = generateSuperSportPrediction("Arsenal", "Chelsea", input, EVALUATION_AT);
    expect(result.prediction).toMatchObject({
      Category: SUPERSPORT_CATEGORY,
      Target_Pts: 20,
      Prediction: expect.stringMatching(/^\d+-\d+$/),
    });
    if (!result.prediction) throw new Error("expected an EP prediction");
    expect(result.diagnostics.expectedPoints).toBeCloseTo(
      10 * result.diagnostics.outcomeProbability + 10 * result.diagnostics.exactProbability,
    );
    expect(result.diagnostics.provenance.csvSha256).toBe("test-sha256");
    expect(result.diagnostics.provenance.home.sampleSizes.xg).toBe(5);
    expect(JSON.stringify(result)).not.toMatch(/valueBet|expectedValue|bookmakerOdds/);
  });

  it("returns DATA INSUFFICIENT only for missing or insufficient causal xG/form", () => {
    const missing = causalInput();
    missing.home = null;
    const missingResult = generateSuperSportPrediction("Arsenal", "Chelsea", missing, EVALUATION_AT);
    expect(missingResult.prediction).toBeNull();
    expect(missingResult.fallback).toMatchObject({ status: "data_insufficient", reason: "input_unavailable" });

    const insufficient = causalInput(fixture(), csv(4));
    const insufficientResult = generateSuperSportPrediction("Arsenal", "Chelsea", insufficient, EVALUATION_AT);
    expect(insufficientResult.fallback).toMatchObject({ status: "data_insufficient" });

    const noXg = causalInput(fixture(), csv(5, true));
    const noXgResult = generateSuperSportPrediction("Arsenal", "Chelsea", noXg, EVALUATION_AT);
    expect(noXgResult.fallback).toMatchObject({ status: "data_insufficient" });
  });

  it("rejects late rows and non-CSV xG provenance instead of using a proxy", () => {
    const late = causalInput();
    late.home!.rows.push({
      ...late.home!.rows[0]!,
      sourceRow: 999,
      dateKey: "2026-12-20",
      kickedAt: AS_OF.getTime(),
    });
    const lateResult = generateSuperSportPrediction("Arsenal", "Chelsea", late, EVALUATION_AT);
    expect(lateResult.fallback).toMatchObject({ status: "data_insufficient" });

    const wrongSource = causalInput();
    wrongSource.stats!.metadata.fieldSources!.home!.xg = "Understat";
    const sourceResult = generateSuperSportPrediction("Arsenal", "Chelsea", wrongSource, EVALUATION_AT);
    expect(sourceResult.fallback).toMatchObject({ status: "data_insufficient" });
  });

  it("rejects a causal row or form that no longer matches its schedule identity", () => {
    const wrongIdentity = causalInput();
    wrongIdentity.home!.rows[0] = {
      ...wrongIdentity.home!.rows[0]!,
      away: "Liverpool",
    };
    const identityResult = generateSuperSportPrediction("Arsenal", "Chelsea", wrongIdentity, EVALUATION_AT);
    expect(identityResult.fallback).toMatchObject({ status: "data_insufficient" });

    const wrongForm = causalInput();
    wrongForm.summary!.homeForm!.games[0]!.scoreFor += 1;
    const formResult = generateSuperSportPrediction("Arsenal", "Chelsea", wrongForm, EVALUATION_AT);
    expect(formResult.fallback).toMatchObject({ status: "data_insufficient" });
  });

  it("classifies a kickoff that passes during resolution as unavailable", () => {
    const lateFixture = fixture({ date: "2026-12-20T11:00:00.000Z" });
    const late = causalInput(lateFixture);
    const result = generateSuperSportPrediction("Arsenal", "Chelsea", late, EVALUATION_AT);
    expect(result).toMatchObject({
      prediction: null,
      reason: "fallback_unavailable",
      fallback: { status: "unavailable" },
    });
  });

  it("keeps provider failure explicitly unavailable and does not need the V8 artifact", () => {
    const failed: SuperSportFallbackInput = {
      ...causalInput(),
      status: "unavailable",
      reason: "fallback_unavailable",
      provenance: null,
    };
    const failedResult = generateSuperSportPrediction("Arsenal", "Chelsea", failed, EVALUATION_AT);
    expect(failedResult).toMatchObject({
      prediction: null,
      reason: "fallback_unavailable",
      fallback: { status: "unavailable" },
    });

    const [generated] = generateV8Predictions(
      [{ home: "Arsenal FC", away: "Chelsea FC" }],
      [causalInput()],
      null,
    );
    expect(generated).toMatchObject({
      source: SUPERSPORT_SOURCE,
      prediction: { Category: SUPERSPORT_CATEGORY, Target_Pts: 20 },
    });
  });
});

describe("SuperSport CSV server resolver", () => {
  it("validates schedule identity and returns ready causal inputs with no market", async () => {
    const { target, options } = resolverOptions();
    const [resolved] = await resolveSuperSportCsvFallback([target], AS_OF, options);
    expect(resolved).toMatchObject({
      kind: SUPERSPORT_SOURCE,
      status: "ready",
      reason: null,
      provenance: {
        csvSha256: "test-sha256",
        identityMatchedRows: 5,
        excludedIdentityRows: 0,
      },
    });
    expect(resolved?.summary?.odds).toBeNull();
    const generated = generateSuperSportPrediction("Arsenal", "Chelsea", resolved!, EVALUATION_AT);
    expect(generated.prediction?.Target_Pts).toBe(20);
  });

  it("returns unavailable for an identity mismatch or fetch failure", async () => {
    const { target, options } = resolverOptions();
    const [mismatch] = await resolveSuperSportCsvFallback([target], AS_OF, {
      ...options,
      fetchSchedule: async () => [fixture({ id: "different", date: "2027-02-21T15:00:00.000Z" })],
    });
    expect(mismatch).toMatchObject({ status: "unavailable", reason: "fallback_unavailable" });

    const [failed] = await resolveSuperSportCsvFallback([target], AS_OF, {
      ...options,
      fetchHistory: async () => { throw new Error("offline"); },
    });
    expect(failed).toMatchObject({ status: "unavailable", reason: "fallback_unavailable" });
  });

  it("returns data insufficient when the CSV lacks causal xG samples", async () => {
    const { target, options } = resolverOptions(csv(5, true));
    const [resolved] = await resolveSuperSportCsvFallback([target], AS_OF, options);
    expect(resolved).toMatchObject({ status: "data_insufficient", reason: "input_unavailable" });
  });

  it("allows EP-only CSVs without shots without relaxing the full parser gate", async () => {
    const text = csv(5, false, false);
    expect(() => parseHistory(text)).toThrow(/HS/);
    const { target, options } = resolverOptions(text);
    const [resolved] = await resolveSuperSportCsvFallback([target], AS_OF, options);
    expect(resolved).toMatchObject({ status: "ready", reason: null });
    expect(resolved?.stats?.home.shots).toBeNull();
    expect(generateSuperSportPrediction("Arsenal", "Chelsea", resolved!, EVALUATION_AT).prediction).not.toBeNull();
  });

  it("uses the fixture season for schedule provenance rather than the request clock", async () => {
    const { target, options } = resolverOptions();
    const [resolved] = await resolveSuperSportCsvFallback(
      [target],
      new Date("2025-01-01T00:00:00.000Z"),
      options,
    );
    expect(resolved?.provenance?.scheduleUrl).toBe(SCHEDULE_URL);
  });
});
