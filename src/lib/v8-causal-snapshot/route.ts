import { NextResponse } from "next/server";
import * as espn from "@/lib/espn";
import type { FixtureLite } from "@/lib/espn";
import { seasonOf } from "@/lib/data/historical";
import { deriveWeek } from "@/lib/matchweek";
import { fetchEspnFixtures } from "@/lib/v4-predictor-sources";
import {
  translateTeamName,
  type Actual,
  type Prediction,
} from "@/lib/v4-predictor";
import { parseNonNegativeIntegerScore } from "@/lib/performance/resultState";
import {
  settleAutoRouteResults,
  syncAutoRoutePredictions,
} from "@/lib/v4-predictor/autoPersistence";
import type { V8PredictionResult } from "@/lib/v8-predictor";
import type { V8IntakeDiagnostic, V8LiveInput } from "@/lib/v8-predictor-server";
import { validV8LiveInput } from "@/lib/v8-predictor-provenance";
import { coordinateV8Snapshot } from "./coordinator";
import { causalSnapshotKey, slateTiming, type SlateTiming } from "./policy";
import type { FreshLeagueOddsResult } from "@/lib/va/realOddsFetcher";
import type {
  V8SnapshotDraft,
  V8SnapshotPayload,
  V8SnapshotQuoteProvenance,
  V8SnapshotRow,
} from "./types";

function parseWeekParam(raw: string | null): number | null {
  if (raw === null || raw.trim() === "") return null;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 38) return NaN;
  return parsed;
}

function postActual(fx: FixtureLite): Actual | null {
  const home = parseNonNegativeIntegerScore(fx.home.score);
  const away = parseNonNegativeIntegerScore(fx.away.score);
  return fx.state === "post" && home !== null && away !== null ? [home, away] : null;
}

function canonicalKickoff(value: string): string {
  return new Date(value).toISOString();
}

function quoteProvenanceFor(
  fixtures: readonly FixtureLite[],
  fresh: FreshLeagueOddsResult | null,
): V8SnapshotQuoteProvenance[] {
  return fixtures.map((fixture) => ({
    fixture_id: fixture.id,
    live_fetch_timestamp: fresh?.liveFetchTimestamp ?? null,
    cache_hit: fresh?.cacheHit ?? null,
    // A fresh response is not, by itself, a drift measurement. Compute drift
    // only when the coordinator has a comparable previous same-book market.
    drift_percentage: null,
  }));
}

function suppressedV8Draft(
  fixtures: readonly FixtureLite[],
  names: readonly { home: string; away: string }[],
  fresh: FreshLeagueOddsResult | null,
  reason: string,
): V8SnapshotDraft {
  const rows: V8SnapshotRow[] = fixtures.map((fixture, index) => ({
    fixtureId: fixture.id,
    kickoffAt: canonicalKickoff(fixture.date),
    leagueSlug: fixture.leagueSlug,
    home: { name: names[index]!.home, logo: fixture.home.logo ?? null },
    away: { name: names[index]!.away, logo: fixture.away.logo ?? null },
    state: fixture.state,
    actual: postActual(fixture),
    form: { home: null, away: null },
    prediction: null,
    category: "V8: SUPPRESSED",
    targetPts: 0,
    status: "suppressed",
    insufficientReason: reason,
    v8: null,
    market: null,
    marketDiagnostics: {
      fixtureId: fixture.id,
      selectedBookmaker: null,
      skippedBookmakers: [],
      issues: [reason],
    },
  }));
  return {
    rows,
    causalObservedAt: Object.fromEntries(fixtures.map((fixture) => [fixture.id, []])),
    quoteProvenance: quoteProvenanceFor(fixtures, fresh),
    settlement: {
      fixtures: fixtures.map((fixture, index) => ({
        home: names[index]!.home,
        away: names[index]!.away,
        kickoffAt: canonicalKickoff(fixture.date),
        state: fixture.state,
      })),
      predictions: fixtures.map(() => null),
      actuals: rows.map((row) => row.actual),
    },
  };
}

/** Generate a candidate only; the coordinator alone decides whether it may publish. */
async function generateV8Draft(
  fixtures: readonly FixtureLite[],
  names: readonly { home: string; away: string }[],
  timing: SlateTiming,
): Promise<V8SnapshotDraft | null> {
  const cutoff = new Date(timing.cutoffAt);
  if (new Date().getTime() >= cutoff.getTime()) return null;

  const [{ generateV8Predictions }, { resolveV8SlateInputs }] = await Promise.all([
    import("@/lib/v8-predictor"),
    import("@/lib/v8-predictor-server"),
  ]);
  const diagnostics: V8IntakeDiagnostic[] = [];
  let freshResponse: FreshLeagueOddsResult | null = null;
  let inputs: (V8LiveInput | null)[];
  try {
    inputs = await resolveV8SlateInputs(
      fixtures,
      names,
      new Date(),
      diagnostics,
      cutoff,
      {
        strictFreshMarkets: true,
        onFreshResponse: (result) => { freshResponse = result; },
      },
    );
  } catch {
    return suppressedV8Draft(fixtures, names, freshResponse, "fresh_quote_fetch_failed");
  }
  if (inputs.length !== fixtures.length || inputs.some((input) => !validV8LiveInput(input))) {
    return suppressedV8Draft(fixtures, names, freshResponse, "causal_input_unavailable");
  }
  let model = null;
  try {
    model = (await import("@/lib/backtest/v8ProductionModel")).getV8ProductionModel();
  } catch {
    // A missing artifact is a row-level model_unavailable state, never a V4/V6
    // or SuperSport fallback.
  }
  // Provider resolution and dynamic imports can cross the lock after the first
  // check. Do not enter the prediction engine at/after the absolute cutoff.
  if (new Date().getTime() >= cutoff.getTime()) return null;
  const results: V8PredictionResult[] = generateV8Predictions(names, inputs, model);
  if (results.length !== fixtures.length || results.some((result) => !result.prediction)) {
    return suppressedV8Draft(fixtures, names, freshResponse, "prediction_unavailable");
  }
  const predictions = results.map((result, index) =>
    validV8LiveInput(inputs[index] ?? null) ? result?.prediction ?? null : null
  );
  const rows: V8SnapshotRow[] = fixtures.map((fixture, index) => {
    const input = inputs[index] ?? null;
    const result = results[index];
    const inputValid = validV8LiveInput(input);
    const pick = predictions[index] ?? null;
    const readyPick = inputValid && pick && result?.prediction ? pick : null;
    const selectedBookmaker = inputValid ? input?.market.bookmaker ?? null : null;
    const diagnostic = diagnostics[index];
    return {
      fixtureId: fixture.id,
      kickoffAt: canonicalKickoff(fixture.date),
      leagueSlug: fixture.leagueSlug,
      home: { name: names[index]!.home, logo: fixture.home.logo ?? null },
      away: { name: names[index]!.away, logo: fixture.away.logo ?? null },
      state: fixture.state,
      actual: postActual(fixture),
      form: { home: null, away: null },
      prediction: readyPick?.Prediction ?? null,
      category: readyPick?.Category ?? "V8: DATA INSUFFICIENT",
      targetPts: readyPick?.Target_Pts ?? 0,
      status: readyPick ? "ready" : "data_insufficient",
      insufficientReason: readyPick ? null : result?.reason ?? "input_unavailable",
      v8: readyPick && result ? result.diagnostics : null,
      market: inputValid && input ? input.market : null,
      marketDiagnostics: diagnostic ? {
        ...diagnostic,
        // A selected book is evidence for a ready pick, not for a rejected
        // input. Keep skipped-book diagnostics for the operator audit.
        selectedBookmaker: inputValid ? diagnostic.selectedBookmaker : null,
      } : {
        fixtureId: fixture.id,
        selectedBookmaker,
        skippedBookmakers: [],
        issues: [],
      },
    };
  });
  const causalObservedAt: Record<string, string[]> = {};
  fixtures.forEach((fixture, index) => {
    const input: V8LiveInput | null = inputs[index] ?? null;
    const inputValid = validV8LiveInput(input);
    const observations = input && inputValid && Array.isArray(input.causalObservedAt)
      ? [...input.causalObservedAt]
      : [];
    // The live bridge already includes the market receipt in causalObservedAt.
    // Add it only when a caller supplied a partial audit; never duplicate it.
    // Invalid inputs contribute no market or causal evidence at all.
    if (input && inputValid && input.market && !observations.includes(input.market.observedAt)) {
      observations.push(input.market.observedAt);
    }
    causalObservedAt[fixture.id] = observations;
  });
  if (rows.some((row) => row.status !== "ready")) {
    return suppressedV8Draft(fixtures, names, freshResponse, "prediction_unavailable");
  }
  return {
    rows,
    causalObservedAt,
    quoteProvenance: quoteProvenanceFor(fixtures, freshResponse),
    settlement: {
      fixtures: fixtures.map((fixture, index) => ({
        home: names[index]!.home,
        away: names[index]!.away,
        kickoffAt: canonicalKickoff(fixture.date),
        state: fixture.state,
      })),
      predictions,
      actuals: rows.map((row) => row.actual),
    },
  };
}

async function persistPublishedDraft(
  week: number,
  payload: V8SnapshotPayload,
): Promise<void> {
  // Never persist the generator's separate settlement projection. It can
  // contain a raw pick for a row that was later marked insufficient. Only a
  // complete set of validated, ready snapshot rows is eligible for the legacy
  // V8-namespaced persistence path.
  if (payload.rows.length === 0 || payload.rows.some((row) =>
    row.status !== "ready" || !row.prediction
  )) return;
  const predictions: Prediction[] = payload.rows.map((row) => ({
    Match: `${row.home.name} vs ${row.away.name}`,
    Category: row.category,
    Prediction: row.prediction!,
    Target_Pts: row.targetPts,
  }));
  await syncAutoRoutePredictions({
    week,
    model: "v8",
    fixtures: payload.rows.map((row) => ({
      home: row.home.name,
      away: row.away.name,
      kickoffAt: row.kickoffAt,
      state: row.state,
    })),
    predictions,
    actuals: payload.rows.map((row) => row.actual),
    // This is the validated publication time, not a later cache-hit time.
    now: new Date(payload.generatedAt),
  });
}

/** V8-only HTTP entry point; legacy models continue through autoRoute. */
export async function getV8CausalSnapshotRoute(request: Request): Promise<NextResponse> {
  const rawWeek = new URL(request.url).searchParams.get("week");
  // Server-only emergency refresh; never expose a quota-consuming public query flag.
  const forceFresh = process.env.V8_FORCE_FRESH === "1";
  const requestedWeek = parseWeekParam(rawWeek);
  if (Number.isNaN(requestedWeek)) {
    return NextResponse.json(
      { error: "Invalid week parameter. Expected an integer between 1 and 38." },
      { status: 400 },
    );
  }

  try {
    const derived = requestedWeek === null ? await deriveWeek(new Date()) : requestedWeek;
    if (derived === null) {
      return NextResponse.json(
        { error: "week_unavailable", message: "Could not determine the current matchweek." },
        { status: 503 },
      );
    }
    let week = derived;
    const primary = await fetchEspnFixtures(week);
    let rawFixtures = primary.fixtures;
    let hasMatchweeks = rawFixtures.some((fixture) => typeof fixture.matchweek === "number");
    let forWeek = hasMatchweeks
      ? rawFixtures.filter((fixture) => fixture.matchweek === week)
      : rawFixtures;
    if (requestedWeek === null) {
      let probe = week;
      while (forWeek.length === 0 && probe < 38) {
        probe += 1;
        rawFixtures = await espn.fetchScoreboard("eng.1", undefined, probe);
        hasMatchweeks = rawFixtures.some((fixture) => typeof fixture.matchweek === "number");
        const candidate = hasMatchweeks
          ? rawFixtures.filter((fixture) => fixture.matchweek === probe)
          : rawFixtures;
        if (candidate.length > 0) {
          week = probe;
          forWeek = candidate;
          break;
        }
      }
    }
    if (forWeek.length === 0 && !primary.attempt.ok) {
      return NextResponse.json(
        { error: "Failed to fetch", message: `No fixture source answered for matchweek ${week}.` },
        { status: 500 },
      );
    }
    const fixtures = [...forWeek].sort(
      (a, b) => Date.parse(a.date) - Date.parse(b.date),
    );
    const timing = slateTiming(fixtures);
    const season = fixtures[0] ? seasonOf(fixtures[0].date) : null;
    const key = season ? causalSnapshotKey(season, week, "eng.1") : null;
    if (!timing || !season || !key) {
      return NextResponse.json(
        { error: "snapshot_unavailable", message: "A valid common-slate cutoff is unavailable." },
        { status: 503 },
      );
    }
    const names = fixtures.map((fixture) => ({
      home: translateTeamName(fixture.home.name),
      away: translateTeamName(fixture.away.name),
    }));
    const actuals = fixtures.map(postActual);

    let coordinated;
    try {
      coordinated = await coordinateV8Snapshot({
        key,
        week,
        season,
        leagueSlug: "eng.1",
        fixtures,
        actuals,
        timing,
        generate: () => generateV8Draft(fixtures, names, timing),
        forceRefresh: forceFresh,
        failClosed: true,
      });
    } catch (error) {
      console.error("V8 causal snapshot coordination failed", error);
      return NextResponse.json(
        { error: "snapshot_unavailable", message: "The causal snapshot store is unavailable." },
        { status: 503 },
      );
    }
    if (coordinated.status === "unavailable") {
      return NextResponse.json(
        { error: "snapshot_unavailable", message: coordinated.reason, week, engine: "v8" },
        { status: 503 },
      );
    }

    try {
      if (coordinated.status === "published") {
        await persistPublishedDraft(week, coordinated.record.payload);
      } else if (actuals.some((actual) => actual !== null)) {
        // A cache hit may still settle results; it never regenerates a pick.
        await settleAutoRouteResults({
          week,
          model: "v8",
          fixtures: fixtures.map((fixture, index) => ({
            home: names[index]!.home,
            away: names[index]!.away,
            kickoffAt: fixture.date,
            state: fixture.state,
          })),
          actuals,
          now: new Date(),
        });
      }
    } catch (error) {
      // Persistence is fail-soft; the already validated immutable response is
      // still safe to serve and the next result-only request can retry.
      console.error("V8 causal snapshot persistence failed", error);
    }
    return NextResponse.json(coordinated.response);
  } catch (error) {
    console.error("V8 causal snapshot route failed", error);
    return NextResponse.json({ error: "Failed to fetch" }, { status: 500 });
  }
}
