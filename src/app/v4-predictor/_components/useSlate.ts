"use client";

/**
 * Fetches one matchweek's slate from the explicitly selected model auto route.
 * The default is V8; legacy analytics passes V4 explicitly.
 *
 * The route derives the current week server-side, so the page never has to
 * guess one. When the caller passes no week the response's `week` field is the
 * authority, and `onResolvedWeek` fires so the page can reflect it in the URL.
 *
 * Fixtures are *not* predicted here — the route already ran the engine. This
 * hook only shapes the payload for display.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type {
  SuperSportEpDiagnostics,
  SuperSportFallbackDiagnostic,
} from "@/lib/supersport-predictor";
import type { V8SnapshotMetadata } from "@/lib/v8-causal-snapshot/types";
import { validV8MarketProvenance } from "@/lib/v8-predictor-provenance";
import { fixtureCutoffAt } from "./fixtureLock";

/** One side's recent record, as the engine saw it when it made the pick. */
export interface SideForm {
  /** Results, most recent first: "W" | "D" | "L". */
  recent: string[];
  /** Points won in the window. */
  points: number;
  /** Points per game over the window. */
  ppg: number;
  /** Consecutive matches without a win. */
  winless: number;
  /** Mean real xG created — null when the window carried no xG. */
  xgFor: number | null;
  /** Mean real xG conceded — null when the window carried no xG. */
  xgAgainst: number | null;
}

export interface SlateRow {
  home: string;
  away: string;
  /** Crest URL, or null when the feed gave none (renders initials instead). */
  homeLogo: string | null;
  awayLogo: string | null;
  category: string;
  prediction: string;
  state: "pre" | "in" | "post";
  /** Final score, only when the fixture is played. */
  actual: [number, number] | null;
  /** Exact-score target: 20 for Snipes/global EV, 10 for legacy locks. */
  targetPts: number;
  /** Explicit engine identity; fallback rows are never relabelled as V8. */
  source?: "v8" | "supersport-causal-csv";
  /** Unavailable is distinct from missing causal xG/form data. */
  status?: "ready" | "data_insufficient" | "unavailable";
  insufficientReason?: string | null;
  /** V8 model diagnostics; these are not leaderboard points. */
  v8?: {
    expectedPoints: number;
    outcomeProbability: number;
    exactProbability: number;
    homeMean: number;
    awayMean: number;
    ensembleWeight: number;
  } | null;
  /** EP-only diagnostics or an explicit fallback failure, with provenance. */
  superSport?: SuperSportEpDiagnostics | SuperSportFallbackDiagnostic | null;
  /** Non-null when the fixture is flagged for manual review. */
  reviewReason: string | null;
  /** Per-side form. Null side = no sample; the UI shows `—` and says why. */
  form: { home: SideForm | null; away: SideForm | null } | null;
  /**
   * Devigged market prices. Legacy V4/V5 rows are null while the informational
   * `MARKET_BLEND_CONFIG.enabled` overlay is false. V8 uses its independent
   * named-book adapter, so a valid V8 row has its own timestamped market even
   * when that legacy flag is false.
   */
  market: {
    home: number;
    draw: number;
    away: number;
    bookmaker?: string;
    observedAt?: string;
    probabilities?: [number, number, number];
  } | null;
  /** Stable identity used only by the server-side quote-check endpoint. */
  fixtureId?: string;
  kickoffAt?: string;
  leagueSlug?: string;
  /** Per-fixture lock boundary supplied by the server, with legacy fallback. */
  cutoffAt?: string | null;
  /** Server-reported lock state; the view also advances it with its clock. */
  locked?: boolean;
}

export type SlateSnapshot = V8SnapshotMetadata;

interface RawTeam { name?: unknown; logo?: unknown }
interface RawForm {
  recent?: unknown; points?: unknown; ppg?: unknown;
  winless?: unknown; xgFor?: unknown; xgAgainst?: unknown;
}
interface RawFixture {
  home?: RawTeam;
  away?: RawTeam;
  state?: unknown;
  actual?: unknown;
  prediction?: unknown;
  category?: unknown;
  targetPts?: unknown;
  source?: unknown;
  status?: unknown;
  insufficientReason?: unknown;
  superSport?: unknown;
  v8?: {
    expectedPoints?: unknown;
    outcomeProbability?: unknown;
    exactProbability?: unknown;
    homeMean?: unknown;
    awayMean?: unknown;
    ensembleWeight?: unknown;
  } | null;
  form?: { home?: RawForm | null; away?: RawForm | null } | null;
  fixtureId?: unknown;
  kickoffAt?: unknown;
  leagueSlug?: unknown;
  cutoffAt?: unknown;
  locked?: unknown;
  market?: {
    home?: unknown;
    draw?: unknown;
    away?: unknown;
    bookmaker?: unknown;
    observedAt?: unknown;
    probabilities?: unknown;
  } | null;
}

function fixtureCutoff(raw: RawFixture): string | null {
  // The persisted kickoff is authoritative; never trust a conflicting
  // response projection to unlock a fixture.
  if (raw.kickoffAt !== undefined) {
    return fixtureCutoffAt(typeof raw.kickoffAt === "string" ? raw.kickoffAt : null);
  }
  // Compatibility for an older response that supplied only its cutoff.
  return typeof raw.cutoffAt === "string" && Number.isFinite(Date.parse(raw.cutoffAt))
    ? raw.cutoffAt
    : null;
}

function sideForm(raw: RawForm | null | undefined): SlateRow["form"] extends null ? never : SideForm | null {
  if (!raw) return null;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
  const points = num(raw.points);
  const ppg = num(raw.ppg);
  if (points === null || ppg === null) return null;
  return {
    recent: Array.isArray(raw.recent) ? raw.recent.filter((r): r is string => typeof r === "string") : [],
    points,
    ppg,
    winless: num(raw.winless) ?? 0,
    xgFor: num(raw.xgFor),
    xgAgainst: num(raw.xgAgainst),
  };
}

function team(raw: RawTeam | undefined): string | null {
  return typeof raw?.name === "string" && raw.name ? raw.name : null;
}

function probabilities(raw: unknown): [number, number, number] | undefined {
  if (!Array.isArray(raw) || raw.length !== 3 ||
      !raw.every((value) => typeof value === "number" && Number.isFinite(value))) return undefined;
  return [raw[0] as number, raw[1] as number, raw[2] as number];
}

export type SlateModel = "v4" | "v5" | "v6" | "v8";

function snapshotMetadata(raw: unknown): SlateSnapshot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  if (typeof value.id !== "string" || !value.id.trim() ||
      typeof value.generatedAt !== "string" ||
      typeof value.earliestKickoffAt !== "string" || typeof value.cutoffAt !== "string" ||
      typeof value.locked !== "boolean" ||
      !(typeof value.nextUpdateAt === "string" || value.nextUpdateAt === null)) return null;
  const generatedMs = Date.parse(value.generatedAt);
  const earliestMs = Date.parse(value.earliestKickoffAt);
  const cutoffMs = Date.parse(value.cutoffAt);
  if (![generatedMs, earliestMs, cutoffMs].every(Number.isFinite) ||
      generatedMs >= cutoffMs || cutoffMs !== earliestMs - 60 * 60_000) return null;
  if ((value.locked && value.nextUpdateAt !== null) ||
      (!value.locked && value.nextUpdateAt === null)) return null;
  if (value.nextUpdateAt !== null) {
    const nextMs = Date.parse(value.nextUpdateAt);
    if (!Number.isFinite(nextMs) || nextMs <= generatedMs || nextMs > cutoffMs) return null;
  }
  return {
    id: value.id,
    generatedAt: value.generatedAt,
    earliestKickoffAt: value.earliestKickoffAt,
    cutoffAt: value.cutoffAt,
    locked: value.locked,
    nextUpdateAt: value.nextUpdateAt,
  };
}

function v8Diagnostics(raw: RawFixture["v8"]): SlateRow["v8"] {
  if (!raw) return null;
  const values = [
    raw.expectedPoints, raw.outcomeProbability, raw.exactProbability,
    raw.homeMean, raw.awayMean, raw.ensembleWeight,
  ];
  if (!values.every((value) => typeof value === "number" && Number.isFinite(value))) return null;
  return {
    expectedPoints: raw.expectedPoints as number,
    outcomeProbability: raw.outcomeProbability as number,
    exactProbability: raw.exactProbability as number,
    homeMean: raw.homeMean as number,
    awayMean: raw.awayMean as number,
    ensembleWeight: raw.ensembleWeight as number,
  };
}

export function useSlate(
  week: number | null,
  onResolvedWeek?: (week: number) => void,
  model: SlateModel = "v8",
) {
  const [rows, setRows] = useState<SlateRow[]>([]);
  const [snapshot, setSnapshot] = useState<SlateSnapshot | null>(null);
  const [resolvedWeek, setResolvedWeek] = useState<number | null>(week);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const requestRef = useRef(0);

  const load = useCallback(
    async (target: number | null) => {
      const id = ++requestRef.current;
      setLoading(true);
      setError(null);
      try {
        const base = model === "v4"
          ? "/api/v4-predictor/auto"
          : model === "v5"
            ? "/api/v5-predictor/auto"
            : model === "v6"
              ? "/api/v6-predictor/auto"
              : "/api/v8-predictor/auto";
        const url = target === null ? base : `${base}?week=${target}`;
        const response = await fetch(url, { cache: "no-store" });
        const data = (await response.json().catch(() => null)) as {
          week?: unknown;
          fixtures?: unknown;
          engine?: unknown;
          snapshot?: unknown;
          error?: unknown;
          message?: unknown;
        } | null;
        if (!response.ok) {
          const message = data && typeof data.message === "string"
            ? data.message
            : data && typeof data.error === "string" ? data.error : `HTTP ${response.status}`;
          throw new Error(message);
        }
        if (id !== requestRef.current) return;
        if (!data) throw new Error("Invalid prediction response");
        if (typeof data.error === "string") {
          throw new Error(typeof data.message === "string" ? data.message : data.error);
        }
        if (model === "v8" && data.engine !== "v8") {
          // Never relabel a V4/V6/legacy or fallback response as a V8 pick.
          throw new Error("V8 engine unavailable");
        }
        if (model !== "v8" && data.engine !== undefined && data.engine !== model) {
          // Legacy routes historically omit `engine`; when it is present it is
          // still an identity check, not permission to relabel another model.
          throw new Error(`Invalid ${model.toUpperCase()} engine response`);
        }

        const returnedWeek =
          typeof data.week === "number" && Number.isInteger(data.week) ? data.week : null;
        if (returnedWeek !== null) {
          setResolvedWeek(returnedWeek);
          onResolvedWeek?.(returnedWeek);
        }

        if (model === "v8" && (!Array.isArray(data.fixtures) || data.fixtures.length === 0)) {
          throw new Error("V8 fixture slate unavailable");
        }
        const raw = Array.isArray(data.fixtures) ? (data.fixtures as RawFixture[]) : [];
        const nextSnapshot = model === "v8" ? snapshotMetadata(data.snapshot) : null;
        if (model === "v8" && !nextSnapshot) {
          throw new Error("V8 causal snapshot unavailable");
        }
        setSnapshot(nextSnapshot);
        const shaped: SlateRow[] = [];
        for (const fx of raw) {
          if (model === "v8") {
            const fallback = fx.source === "supersport-causal-csv" ||
              (typeof fx.category === "string" && fx.category.startsWith("SUPERSPORT:"));
            if (fallback) throw new Error("V8 fallback unavailable");
            if ((fx.source !== undefined && fx.source !== "v8") ||
                typeof fx.category !== "string" || !fx.category.startsWith("V8:")) {
              throw new Error("Invalid V8 fixture response");
            }
            if (fx.status !== "ready" && fx.status !== "data_insufficient" && fx.status !== "unavailable") {
              throw new Error("Invalid V8 fixture status");
            }
          }
          const home = team(fx.home);
          const away = team(fx.away);
          if (!home || !away) {
            if (model === "v8") throw new Error("Invalid V8 fixture identity");
            continue;
          }
          const source = model === "v8" ? "v8" as const : undefined;
          const reportedStatus: "ready" | "data_insufficient" | "unavailable" = model === "v8"
            ? fx.status as "ready" | "data_insufficient" | "unavailable"
            : fx.status === "data_insufficient" || fx.status === "unavailable"
              ? fx.status
              : "ready" as const;
          const v8MarketValid = model !== "v8" || validV8MarketProvenance(fx.market);
          const invalidPrediction = reportedStatus === "ready" &&
            (typeof fx.prediction !== "string" || !/^\d+-\d+$/.test(fx.prediction));
          const provenanceFailure = model === "v8" && reportedStatus === "ready" &&
            (!v8MarketValid || invalidPrediction);
          // The server validates the ten-observation causal audit before it can
          // publish a ready row. At this browser boundary, never display a scoreline
          // if that server contract is visibly broken (notably a missing market).
          // Legacy routes omit status, so an absent/malformed pick is insufficient
          // too; their valid form evidence does not manufacture a prediction.
          const status: "ready" | "data_insufficient" | "unavailable" =
            invalidPrediction || provenanceFailure ? "data_insufficient" : reportedStatus;
          const prediction = status === "data_insufficient"
            ? "DATA INSUFFICIENT"
            : status === "unavailable"
              ? "UNAVAILABLE"
              : typeof fx.prediction === "string" ? fx.prediction : "—";
          const category = provenanceFailure
            ? "V8: DATA INSUFFICIENT"
            : status !== "ready"
              ? typeof fx.category === "string" && fx.category
                ? fx.category
                : model === "v8" ? "V8: DATA INSUFFICIENT" : "LOCK: Unknown"
              : typeof fx.category === "string" ? fx.category : "LOCK: Unknown";
          const state =
            fx.state === "post" || fx.state === "in" ? fx.state : ("pre" as const);
          const actual = Array.isArray(fx.actual) && fx.actual.length === 2
            ? ([Number(fx.actual[0]), Number(fx.actual[1])] as [number, number])
            : null;
          const exactTarget = prediction.startsWith("SNIPE") || category.startsWith("SNIPE:") ||
            category === "GLOBAL EV" || category.startsWith("GLOBAL EP:") ||
            category === "V5: XG SAFETY NET" || category === "V6: HYBRID MARKET" ||
            category === "V8: NO-CHEAT ENSEMBLE" || category === "SUPERSPORT: CAUSAL CSV EP";
          shaped.push({
            home,
            away,
            homeLogo: typeof fx.home?.logo === "string" ? fx.home.logo : null,
            awayLogo: typeof fx.away?.logo === "string" ? fx.away.logo : null,
            category,
            prediction,
            state,
            actual,
            source,
            targetPts: status !== "ready"
              ? 0
              : typeof fx.targetPts === "number" && Number.isFinite(fx.targetPts)
                ? fx.targetPts
                : exactTarget ? 20 : 10,
            status,
            insufficientReason: status !== "ready"
              ? provenanceFailure
                ? v8MarketValid ? "prediction_unavailable" : "market_unavailable"
                : invalidPrediction
                  ? "prediction_unavailable"
                  : typeof fx.insufficientReason === "string" ? fx.insufficientReason : "input_unavailable"
              : null,
            v8: status === "ready" && source === "v8" ? v8Diagnostics(fx.v8) : null,
            superSport: null,
            reviewReason: null,
            form: fx.form
              ? { home: sideForm(fx.form.home), away: sideForm(fx.form.away) }
              : null,
            market:
              status === "ready" &&
              fx.market &&
              typeof fx.market.home === "number" && Number.isFinite(fx.market.home) &&
              typeof fx.market.draw === "number" && Number.isFinite(fx.market.draw) &&
              typeof fx.market.away === "number" && Number.isFinite(fx.market.away)
                ? {
                    home: fx.market.home,
                    draw: fx.market.draw,
                    away: fx.market.away,
                    ...(typeof fx.market.bookmaker === "string" ? { bookmaker: fx.market.bookmaker } : {}),
                    ...(typeof fx.market.observedAt === "string" ? { observedAt: fx.market.observedAt } : {}),
                    ...(probabilities(fx.market.probabilities) ? { probabilities: probabilities(fx.market.probabilities)! } : {}),
                  }
                : null,
            fixtureId: typeof fx.fixtureId === "string" ? fx.fixtureId : undefined,
            kickoffAt: typeof fx.kickoffAt === "string" ? fx.kickoffAt : undefined,
            leagueSlug: typeof fx.leagueSlug === "string" ? fx.leagueSlug : undefined,
            cutoffAt: fixtureCutoff(fx),
            locked: typeof fx.locked === "boolean" ? fx.locked : undefined,
          });
        }
        setRows(shaped);
      } catch (caught) {
        if (id !== requestRef.current) return;
        setError(caught instanceof Error ? caught.message : "Could not load fixtures.");
        setRows([]);
        setSnapshot(null);
      } finally {
        if (id === requestRef.current) setLoading(false);
      }
    },
    [onResolvedWeek, model],
  );

  useEffect(() => {
    let current = true;
    // Start after this effect commits; the loader updates its own loading state.
    void Promise.resolve().then(() => {
      if (current) void load(week);
    });
    return () => {
      current = false;
      requestRef.current += 1;
    };
  }, [week, load]);

  return { rows, snapshot, resolvedWeek, loading, error, reload: () => load(week) };
}
