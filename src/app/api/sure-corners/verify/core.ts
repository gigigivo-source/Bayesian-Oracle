// ĞIGI GIVØ — Sure Bet Corners post-match verification.
//
// Settles every pending Sure Bet corner pick — performance_log rows with
// rankingMode = 'S' and outcome = 'pending' — against real match data:
//
//   · the final result comes from the multi-source result lookup used by the
//     settlement cron (ESPN summary first, then TheSportsDB / OpenLigaDB /
//     API-Football by team names + date);
//   · the corner statistics come from the multi-source stats aggregator
//     (CanonicalMatchStats), cache-first like the settlement engine;
//   · the outcome is resolved by src/lib/settlement/sureCornerOutcomes,
//     which reuses the settlement engine's evaluateLeg for O/U lines.
//
// A pick stays pending while its match has no final result anywhere or its
// corner stats have not been published yet — the next run retries it.
//
// This lives in ./core.ts (per the repo convention documented on the other
// cron routes) so the route file exports only what the App Router validator
// allows, and so the shared implementation below can be imported by the
// server action in src/app/sure-corners/actions.ts.
//
// Auth is NOT handled here: POST/GET in ./route.ts require the CRON_SECRET
// bearer token, while the server action is a trusted in-process call.

import { db } from "@/db";
import { performanceLog } from "@/db/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { MatchResult } from "@/lib/settlement/evaluate";
import {
  resolveSureCornerOutcome,
  type SureCornerOutcome,
} from "@/lib/settlement/sureCornerOutcomes";
import { fetchOracleStats, peekOracleStats } from "@/lib/data/oracleStatsService";
import type { CanonicalMatchStats } from "@/lib/data/types";
import { lookupMultiSourceResult } from "../../cron/daily-picks/core";

export interface VerifyDetail {
  eventId: string;
  match: string;
  market: string;
  /** A still-pending pick reports "PENDING" (not counted as failed). */
  outcome: SureCornerOutcome | "PENDING";
}

export interface VerifySummary {
  total: number;
  updated: number;
  failed: number;
  details: VerifyDetail[];
}

type SurePickRow = typeof performanceLog.$inferSelect;

// ─── Data lookups ────────────────────────────────────────────────────────────

async function resolveResult(row: SurePickRow): Promise<MatchResult | null> {
  return lookupMultiSourceResult({
    eventId: row.eventId,
    leagueSlug: row.leagueSlug,
    matchLabel: row.matchLabel,
    matchDate: row.matchDate,
  });
}

/** Cache-first canonical stats, exactly like the settlement engine. */
async function resolveStats(result: MatchResult): Promise<CanonicalMatchStats | null> {
  const query = {
    leagueSlug: result.leagueSlug,
    eventId: result.eventId,
    homeTeam: result.homeName,
    awayTeam: result.awayName,
    date: result.date,
    // Settlement rows are finished matches — per-match stats only, and the
    // cache key is state-aware, so this must match the settle engine's key.
    state: "post" as const,
  };
  return peekOracleStats(query)?.stats ?? (await fetchOracleStats(query)).stats;
}

function detailOutcomeForUpdate(outcome: SureCornerOutcome): string {
  // Binary accountability: only WIN maps to HIT — LOSS, and any resolver
  // PUSH/VOID, are MISSes.
  return outcome === "WIN" ? "HIT" : "MISS";
}

// ─── The verification pass ───────────────────────────────────────────────────

/** Raised on an unexpected failure so callers can map it to a 500. */
export class SureCornersVerifyError extends Error {}

/**
 * Runs the verification pass. Callers own authorization.
 * Throws `SureCornersVerifyError` on unexpected failure.
 */
export async function runSureCornersVerify(): Promise<VerifySummary> {
  try {
    const pending = await db
      .select()
      .from(performanceLog)
      .where(and(
        eq(performanceLog.rankingMode, "S"),
        eq(performanceLog.outcome, "pending"),
      ));

    console.info(`[SureCorners] Verifying ${pending.length} pending picks...`);
    if (pending.length === 0) {
      console.info("[SureCorners] Verification complete: 0 updated, 0 failed");
      return { total: 0, updated: 0, failed: 0, details: [] };
    }

    // Group by eventId so each match's result + stats is fetched only once.
    const byEvent = new Map<string, SurePickRow[]>();
    for (const row of pending) {
      const group = byEvent.get(row.eventId) ?? [];
      group.push(row);
      byEvent.set(row.eventId, group);
    }

    let updated = 0;
    let failed = 0;
    const details: VerifyDetail[] = [];

    for (const [eventId, picks] of byEvent) {
      const first = picks[0];
      try {
        let result: MatchResult | null = null;
        try {
          result = await resolveResult(first);
        } catch (error) {
          console.warn(
            `[SureCorners] ${first.matchLabel}: result lookup failed (${error instanceof Error ? error.message : String(error)})`,
          );
        }

        if (!result) {
          // The match has not finished anywhere yet — keep every pick pending.
          for (const pick of picks) {
            details.push({ eventId, match: pick.matchLabel, market: pick.market ?? "", outcome: "PENDING" });
          }
          continue;
        }

        const stats = await resolveStats(result).catch(() => null);

        for (const pick of picks) {
          const market = pick.market ?? "";
          const selection = pick.selection ?? "";
          const resolved = resolveSureCornerOutcome(market, selection, result, stats);
          if (resolved === null) {
            details.push({ eventId, match: pick.matchLabel, market, outcome: "PENDING" });
            continue;
          }
          // Binary accountability: feature grades are strictly WIN/LOSS —
          // a resolver PUSH/VOID (line-push, determinable void) is a MISS.
          const outcome: "WIN" | "LOSS" = resolved === "WIN" ? "WIN" : "LOSS";

          // Guarded update: only settle rows still 'pending' so a concurrent
          // verify run can never settle the same pick twice.
          const previousDetail = Array.isArray(pick.top10Detail)
            ? (pick.top10Detail as Array<Record<string, unknown>>)
            : [];
          const marketSnapshot = pick.market === null
            ? isNull(performanceLog.market)
            : eq(performanceLog.market, pick.market);
          const selectionSnapshot = pick.selection === null
            ? isNull(performanceLog.selection)
            : eq(performanceLog.selection, pick.selection);
          const featureSnapshot = pick.feature === null
            ? isNull(performanceLog.feature)
            : eq(performanceLog.feature, pick.feature);
          const changed = await db
            .update(performanceLog)
            .set({
              outcome,
              settledAt: new Date(),
              homeScore: result.homeScore,
              awayScore: result.awayScore,
              actualResultStatus: "verified",
              actualResultSource: result.resultSource ?? "settlement-provider",
              actualResultVerifiedAt: new Date(),
              actualResultReason: null,
              hits: outcome === "WIN" ? 1 : 0,
              misses: outcome === "LOSS" ? 1 : 0,
              pending: 0,
              accuracy: outcome === "WIN" ? 1 : 0,
              top10Detail: previousDetail.map((entry) =>
                entry.name === market
                  ? { ...entry, outcome: detailOutcomeForUpdate(outcome) }
                  : entry,
              ),
            })
            .where(and(
              eq(performanceLog.id, pick.id),
              eq(performanceLog.outcome, "pending"),
              eq(performanceLog.pending, pick.pending),
              marketSnapshot,
              selectionSnapshot,
              featureSnapshot,
              sql`${performanceLog.top10Detail} = ${JSON.stringify(pick.top10Detail)}::jsonb`,
            ))
            .returning({ id: performanceLog.id });

          if (!changed[0]) {
            failed++;
            continue;
          }

          updated++;
          console.info(`[SureCorners] Match ${pick.matchLabel}: ${market} → ${outcome}`);
          details.push({ eventId, match: pick.matchLabel, market, outcome });
        }
      } catch (error) {
        failed += picks.length;
        console.error(
          `[SureCorners] ${first.matchLabel}: verification error (${error instanceof Error ? error.message : String(error)})`,
        );
        for (const pick of picks) {
          details.push({ eventId, match: pick.matchLabel, market: pick.market ?? "", outcome: "PENDING" });
        }
      }
    }

    console.info(`[SureCorners] Verification complete: ${updated} updated, ${failed} failed`);
    return { total: pending.length, updated, failed, details };
  } catch (error) {
    console.error("[SureCorners] Verification failed:", error);
    throw new SureCornersVerifyError("Verification failed");
  }
}
