// Server-only persistence for the V4/V5/V6/V8 auto routes.
//
// The browser never supplies a prediction, actual score, or total to this
// module. The route passes server-generated picks and provider-verified post
// states; the database transaction below makes snapshot creation idempotent.

import { eq, sql } from "drizzle-orm";
import type { V4PredictionRow } from "@/db/schema";
import { normaliseTeamName, seasonOf } from "@/lib/data/historical";
import { canCapturePreMatchForecast } from "@/lib/performance/provenance";
import {
  calculateScore,
  isScoreline,
  translateTeamName,
  type Actual,
  type Prediction,
} from "../v4-predictor";

type V4Database = typeof import("@/db").db;
type V4Transaction = Parameters<Parameters<V4Database["transaction"]>[0]>[0];

export interface AutoRouteFixture {
  home: string;
  away: string;
  kickoffAt: string;
  state: string;
}

export type AutoPredictionModel = "v4" | "v5" | "v6" | "v8";

export interface AutoResultInput {
  week: number;
  fixtures: readonly AutoRouteFixture[];
  actuals: readonly (Actual | null)[];
  now?: Date;
  /** Namespace snapshots so V5 can never settle a V4 forecast by collision. */
  model?: AutoPredictionModel;
}

export interface AutoSyncInput extends AutoResultInput {
  predictions: readonly Prediction[];
}

export interface StoredAutoFixture {
  home: string;
  away: string;
  kickoffAt: string;
}

export type AutoPersistenceStatus =
  | "disabled"
  | "persisted"
  | "existing"
  | "settled"
  | "skipped"
  | "error";

export interface AutoPersistenceResult {
  status: AutoPersistenceStatus;
  id?: number;
  totalScore?: number;
  reason?: string;
}

function validPrediction(value: unknown): value is Prediction {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return (
    typeof row.Match === "string" && row.Match.length > 0 && row.Match.length <= 405 &&
    typeof row.Category === "string" && row.Category.length > 0 && row.Category.length <= 200 &&
    typeof row.Prediction === "string" && isScoreline(row.Prediction) &&
    Number.isInteger(row.Target_Pts) && (row.Target_Pts as number) >= 0
  );
}

const MODEL_CATEGORIES: Record<Exclude<AutoPredictionModel, "v4">, readonly string[]> = {
  v5: ["V5: XG SAFETY NET", "V5: SAFETY NET"],
  v6: ["V6: HYBRID MARKET"],
  v8: ["V8: NO-CHEAT ENSEMBLE"],
};

function predictionMatchesFixture(
  prediction: Prediction,
  fixture: { home: string; away: string } | undefined,
): boolean {
  if (!fixture || typeof fixture.home !== "string" || typeof fixture.away !== "string") return false;
  const match = /^(.+?) vs (.+)$/.exec(prediction.Match);
  if (!match) return false;
  const home = match[1]!;
  const away = match[2]!;
  return Boolean(home.trim() && away.trim() && fixture.home.trim() && fixture.away.trim()) &&
    sameTeam(home, fixture.home) && sameTeam(away, fixture.away);
}

function validPredictionForModel(value: unknown, model: AutoPredictionModel): value is Prediction {
  if (!validPrediction(value)) return false;
  if (model === "v4") {
    // V4 also retains its legacy GLOBAL EV/SNIPE labels. Never let one of the
    // newer model namespaces borrow the legacy snapshot key.
    return !/^(?:V5|V6|V8|SUPERSPORT):/.test(value.Category);
  }
  return MODEL_CATEGORIES[model]?.includes(value.Category) ?? false;
}

function canonicalKickoff(value: string): string | null {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

/** Season qualification prevents the same MW number in different years colliding. */
export function autoMatchweekKey(
  week: number,
  kickoffAt: string,
  model: AutoPredictionModel = "v4",
): string | null {
  if (!Number.isInteger(week) || week < 1 || week > 38) return null;
  const season = seasonOf(kickoffAt);
  if (!season) return null;
  return model === "v4" ? `${season}:MW${week}` : `${season}:MW${week}:${model}`;
}

function storedFixture(value: unknown): StoredAutoFixture | null {
  if (Array.isArray(value) && value.length >= 2 &&
      typeof value[0] === "string" && typeof value[1] === "string") {
    // Legacy rows stored [home, away]. They can still be settled by name within
    // the season-qualified matchweek, but have no independent timestamp check.
    return { home: value[0], away: value[1], kickoffAt: "" };
  }
  if (!value || typeof value !== "object") return null;
  const row = value as Record<string, unknown>;
  if (typeof row.home !== "string" || typeof row.away !== "string" ||
      typeof row.kickoffAt !== "string") return null;
  const kickoffAt = canonicalKickoff(row.kickoffAt);
  if (!row.home.trim() || !row.away.trim() || !kickoffAt) return null;
  return { home: row.home, away: row.away, kickoffAt };
}

function actualPair(value: unknown): Actual | null {
  if (!Array.isArray(value) || value.length !== 2) return null;
  const home = value[0];
  const away = value[1];
  if (!Number.isSafeInteger(home) || !Number.isSafeInteger(away) ||
      (home as number) < 0 || (away as number) < 0) return null;
  return [home as number, away as number];
}

function sameTeam(left: string, right: string): boolean {
  return normaliseTeamName(translateTeamName(left)) === normaliseTeamName(translateTeamName(right));
}

function sameKickoff(stored: string, current: string): boolean {
  if (!stored) return true; // legacy [home, away] row
  const a = Date.parse(stored);
  const b = Date.parse(current);
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  // Provider reschedules are common. Six hours keeps the identity check tight
  // while allowing the same fixture to move between the two feeds.
  return Math.abs(a - b) <= 6 * 60 * 60 * 1000;
}

function inputIsPreMatchSnapshot(input: AutoSyncInput, nowMs: number): boolean {
  return input.fixtures.length > 0 && input.fixtures.every((fixture, index) =>
    fixture.state === "pre" &&
    input.actuals[index] === null &&
    canCapturePreMatchForecast("pre", fixture.kickoffAt, nowMs),
  );
}

async function lockAndFind(
  tx: V4Transaction,
  key: string,
  v4Predictions: typeof import("@/db/schema").v4Predictions,
): Promise<V4PredictionRow | null> {
  // The lock is transaction-scoped and released automatically on commit or
  // rollback. It prevents two simultaneous public GETs from inserting the same
  // season/week snapshot without requiring a destructive schema migration.
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${key}))`);
  const rows = await tx
    .select()
    .from(v4Predictions)
    .where(eq(v4Predictions.matchweek, key))
    .limit(1);
  return (rows[0] as V4PredictionRow | undefined) ?? null;
}

async function persistSnapshot(
  input: AutoSyncInput,
  key: string,
  fixtures: StoredAutoFixture[],
): Promise<AutoPersistenceResult> {
  const { db } = await import("@/db");
  const { v4Predictions } = await import("@/db/schema");
  return db.transaction(async (tx) => {
    const existing = await lockAndFind(tx, key, v4Predictions);
    if (existing) return { status: "existing" as const, id: existing.id };
    const [saved] = await tx
      .insert(v4Predictions)
      .values({
        matchweek: key,
        fixtures,
        predictions: input.predictions.map((prediction) => ({ ...prediction })),
        actuals: null,
        totalScore: null,
      })
      .returning({ id: v4Predictions.id });
    return { status: "persisted" as const, id: saved.id };
  });
}

async function settleSnapshot(
  input: AutoResultInput,
  key: string,
): Promise<AutoPersistenceResult> {
  const { db } = await import("@/db");
  const { v4Predictions } = await import("@/db/schema");
  return db.transaction(async (tx) => {
    const row = await lockAndFind(tx, key, v4Predictions);
    if (!row) return { status: "skipped" as const, reason: "no_saved_snapshot" };
    if (!Array.isArray(row.fixtures) || !Array.isArray(row.predictions)) {
      return { status: "skipped" as const, reason: "invalid_saved_snapshot" };
    }
    const savedFixtures = row.fixtures.map(storedFixture);
    const savedPredictions = row.predictions;
    if (
      savedFixtures.length !== input.fixtures.length ||
      savedFixtures.some((fixture) => fixture === null) ||
      savedPredictions.length !== savedFixtures.length ||
      !savedPredictions.every(validPrediction)
    ) return { status: "skipped" as const, reason: "invalid_saved_snapshot" };
    if (savedPredictions.some((prediction) =>
      typeof prediction.Category === "string" && prediction.Category.startsWith("SUPERSPORT:")
    )) return { status: "skipped" as const, reason: "read_only_supersport_fallback" };
    const fixtures = savedFixtures as StoredAutoFixture[];
    const model = input.model ?? "v4";
    if (savedPredictions.some((prediction, index) =>
      !validPredictionForModel(prediction, model) ||
      !predictionMatchesFixture(prediction, fixtures[index])
    )) return { status: "skipped" as const, reason: "invalid_saved_snapshot" };

    // Match every stored fixture to exactly one current provider row before
    // accepting any score. A name-only or partial match must never settle a
    // different match or a different season.
    const used = new Set<number>();
    const currentIndexBySaved: number[] = [];
    for (const saved of fixtures) {
      const index = input.fixtures.findIndex((current, candidate) =>
        !used.has(candidate) &&
        sameTeam(saved.home, current.home) &&
        sameTeam(saved.away, current.away) &&
        sameKickoff(saved.kickoffAt, current.kickoffAt),
      );
      if (index < 0) return { status: "skipped" as const, reason: "fixture_mismatch" };
      used.add(index);
      currentIndexBySaved.push(index);
    }

    const previousActuals: (Actual | null)[] = Array.isArray(row.actuals)
      ? row.actuals.map((value) => value === null ? null : actualPair(value))
      : [];
    while (previousActuals.length < fixtures.length) previousActuals.push(null);
    const merged: (Actual | null)[] = fixtures.map((_, index) => previousActuals[index] ?? null);
    let changed = false;
    for (let savedIndex = 0; savedIndex < fixtures.length; savedIndex++) {
      const currentIndex = currentIndexBySaved[savedIndex];
      const current = input.fixtures[currentIndex];
      const supplied = input.actuals[currentIndex];
      // Only a provider post state with two non-negative integer scores is a
      // verified result. Client-shaped actual arrays are never accepted here.
      if (current.state !== "post" || supplied === null) continue;
      const verified = actualPair(supplied);
      if (!verified) continue;
      const old = merged[savedIndex];
      if (!old || old[0] !== verified[0] || old[1] !== verified[1]) changed = true;
      merged[savedIndex] = verified;
    }
    if (!changed) return { status: "skipped" as const, reason: "no_new_verified_results" };

    const scoredPredictions: Prediction[] = [];
    const scoredActuals: Actual[] = [];
    for (let index = 0; index < fixtures.length; index++) {
      const actual = merged[index];
      if (!actual) continue;
      scoredPredictions.push(savedPredictions[index]);
      scoredActuals.push(actual);
    }
    const [, totalScore] = calculateScore(scoredPredictions, scoredActuals);
    await tx
      .update(v4Predictions)
      .set({ actuals: merged, totalScore })
      .where(eq(v4Predictions.id, row.id));
    return { status: "settled" as const, id: row.id, totalScore };
  });
}

/**
 * Settle an already-saved forecast without generating a new prediction.
 * This is the result-only path used when historical λ is temporarily
 * unavailable on a post-match request.
 */
export async function settleAutoRouteResults(
  input: AutoResultInput,
): Promise<AutoPersistenceResult> {
  if (!process.env.DATABASE_URL?.trim()) return { status: "disabled" };
  const nowMs = (input.now ?? new Date()).getTime();
  if (!Number.isFinite(nowMs) || input.fixtures.length === 0 ||
      input.fixtures.length > 20 || input.actuals.length !== input.fixtures.length) {
    return { status: "error", reason: "invalid_auto_route_payload" };
  }
  const firstKickoff = canonicalKickoff(input.fixtures[0].kickoffAt);
  const key = firstKickoff ? autoMatchweekKey(input.week, firstKickoff, input.model) : null;
  if (!key) return { status: "error", reason: "invalid_kickoff" };
  if (!input.actuals.some((actual) => actual !== null)) {
    return { status: "skipped", reason: "no_verified_results" };
  }
  try {
    return await settleSnapshot(input, key);
  } catch (error) {
    console.error("V4 auto prediction settlement failed", error);
    return { status: "error", reason: "database_unavailable" };
  }
}

/**
 * Synchronize one auto-route response with the trusted saved snapshot.
 * Database failures are logged and do not take down the public prediction
 * response; the next request retries idempotently.
 */
export async function syncAutoRoutePredictions(
  input: AutoSyncInput,
): Promise<AutoPersistenceResult> {
  // SuperSport CSV fallback output is read-only. Reject it here as well as in
  // the route so no future caller can accidentally store it under V8 (or any
  // other existing snapshot namespace) by category collision.
  if (Array.isArray(input.predictions) && input.predictions.some((prediction) =>
    prediction && typeof prediction.Category === "string" &&
    prediction.Category.startsWith("SUPERSPORT:")
  )) {
    return { status: "skipped", reason: "read_only_supersport_fallback" };
  }
  // The DB module deliberately requires DATABASE_URL. Keeping this guard also
  // makes route tests and local offline replays truly read-only.
  if (!process.env.DATABASE_URL?.trim()) return { status: "disabled" };
  const nowMs = (input.now ?? new Date()).getTime();
  const model = input.model ?? "v4";
  if (!Number.isFinite(nowMs) || input.fixtures.length === 0 ||
      input.fixtures.length > 20 || input.predictions.length !== input.fixtures.length ||
      input.actuals.length !== input.fixtures.length ||
      !input.predictions.every((prediction, index) =>
        validPredictionForModel(prediction, model) &&
        predictionMatchesFixture(prediction, input.fixtures[index])
      )) {
    return { status: "error", reason: "invalid_auto_route_payload" };
  }
  const firstKickoff = canonicalKickoff(input.fixtures[0].kickoffAt);
  const key = firstKickoff ? autoMatchweekKey(input.week, firstKickoff, model) : null;
  if (!key) return { status: "error", reason: "invalid_kickoff" };

  try {
    if (inputIsPreMatchSnapshot(input, nowMs)) {
      const fixtures: StoredAutoFixture[] = [];
      for (const fixture of input.fixtures) {
        const kickoffAt = canonicalKickoff(fixture.kickoffAt);
        if (!kickoffAt || !fixture.home.trim() || !fixture.away.trim()) {
          return { status: "error", reason: "invalid_fixture" };
        }
        fixtures.push({ home: fixture.home, away: fixture.away, kickoffAt });
      }
      return await persistSnapshot(input, key, fixtures);
    }
    if (!input.actuals.some((actual) => actual !== null)) {
      return { status: "skipped", reason: "no_verified_results" };
    }
    return await settleSnapshot(input, key);
  } catch (error) {
    console.error("V4 auto prediction persistence failed", error);
    return { status: "error", reason: "database_unavailable" };
  }
}
