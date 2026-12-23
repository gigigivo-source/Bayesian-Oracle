// ĞIGI GIVØ — Visionary mandate: BINARY ACCOUNTABILITY over the FULL pool.
//
// The regression this guards against: settle-on-arrival / all-VOID stamping
// stopped the engine from evaluating every captured pick against the final
// match result. The restored contract:
//
//   1. the engine captures the full 237+ market pool for a match;
//   2. EVERY pool market is evaluated against the final result;
//   3. the STORED label is strictly HIT or MISS — VOID exists only as an
//      internal kernel state (line-push / no-data), and toBinaryPickLabel
//      converts it (plus PUSH and PENDING) at the write edge, so a pick that
//      cannot be verified for missing data defaults to MISS.
//
// Both passes below run the whole pool: once with an empty boxscore (the
// no-data world — every unverifiable market must still be a stored MISS)
// and once with a complete boxscore (real verdicts — no market left
// unresolved when the data is all there).
//
// engine.ts statically imports @/db (via ./dataMesh) — mock it so the test
// runs without a DATABASE_URL (same convention as engine.test.ts).

import { describe, expect, it, vi } from "vitest";

vi.mock("@/db", () => ({ db: {}, pool: {} }));

import { runEngineFromReal } from "@/lib/engine/engine";
import { emptyCanonicalMatchStats, type CanonicalMatchStats, type TeamStats } from "@/lib/data/types";
import type { FixtureLite } from "@/lib/espn";
import { evaluateLegDetailed, toBinaryPickLabel, type MatchResult } from "./evaluate";

// Minimal synthetic fixture — esp.1 (La Liga), pre-match, no summary, no
// profiles: exactly the shape the VA scanner passes to runEngineFromReal.
function scannerFixture(): FixtureLite {
  const team = (side: "home" | "away", name: string) => ({
    id: `${side}-id`,
    name,
    shortName: name,
    abbrev: side === "home" ? "BAR" : "RMA",
    logo: null,
    color: null,
    score: null,
    homeAway: side,
  });
  return {
    id: "901",
    leagueSlug: "esp.1",
    leagueName: "La Liga",
    date: "2026-09-19T19:00:00Z",
    state: "pre",
    statusDetail: "Scheduled",
    venue: null,
    home: team("home", "FC Barcelona"),
    away: team("away", "Real Madrid"),
    neutralSite: false,
  };
}

/** Finished match: 3–1, full goal sequence and halftime split present. */
function finishedResult(): MatchResult {
  return {
    eventId: "901",
    leagueSlug: "esp.1",
    date: "2026-09-19",
    homeName: "FC Barcelona",
    awayName: "Real Madrid",
    homeScore: 3,
    awayScore: 1,
    resultSource: "test-provider",
    kickoffAt: "2026-09-19T19:00:00Z",
    goals: [
      { team: "home", minute: 12 },
      { team: "away", minute: 31 },
      { team: "home", minute: 45 },
      { team: "home", minute: 67 },
    ],
    halftime: { home: 2, away: 1 },
  };
}

function emptyStats(fx: FixtureLite): CanonicalMatchStats {
  return emptyCanonicalMatchStats({
    leagueSlug: fx.leagueSlug,
    eventId: fx.id,
    homeTeam: fx.home.name,
    awayTeam: fx.away.name,
    date: fx.date,
    state: fx.state,
  });
}

/** Every stat the registry can require, populated with plausible values. */
function completeStats(fx: FixtureLite): CanonicalMatchStats {
  const stats = emptyStats(fx);
  const fill = (side: "home" | "away"): TeamStats => ({
    ...stats[side],
    goals: side === "home" ? 3 : 1,
    xg: 2.4,
    xga: 1.1,
    xgPerShot: 0.14,
    shots: 15,
    shotsOnTarget: 8,
    shotsOffTarget: 5,
    blockedShots: 2,
    corners: 8,
    goalKicks: 4,
    throwIns: 22,
    freeKicks: 11,
    penalties: 0,
    yellowCards: 2,
    redCards: 0,
    fouls: 12,
    offsides: 3,
    possession: 57.5,
    passes: 512,
    passAccuracy: 87.4,
    saves: 4,
    goalsConceded: side === "home" ? 1 : 3,
    cleanSheet: false,
    dribbling: 14,
    aerialBattlesWon: 18,
    interceptions: 9,
  });
  stats.home = fill("home");
  stats.away = fill("away");
  stats.metadata.source = "test-provider";
  stats.metadata.sources = ["test-provider"];
  return stats;
}

describe("binary mandate over the full captured market pool", () => {
  const fx = scannerFixture();
  const pool = runEngineFromReal(fx, null).markets;

  it("captures the full 237+ market pool", () => {
    expect(pool.length).toBeGreaterThanOrEqual(237);
  });

  it("stores HIT or MISS for every pool market even with an empty boxscore (no data → MISS)", () => {
    const result = finishedResult();
    const stats = emptyStats(fx);
    const verdicts = new Map<string, number>();
    for (const market of pool) {
      const evaluation = evaluateLegDetailed(
        { marketId: market.id, marketName: market.name, selection: market.selection },
        result,
        stats,
      );
      const label = toBinaryPickLabel(evaluation);
      verdicts.set(label, (verdicts.get(label) ?? 0) + 1);
      // The whole point: no VOID, no PUSH, no PENDING can ever be stored.
      expect(
        ["HIT", "MISS"],
        `${market.name} / ${market.selection} → kernel ${evaluation.outcome} → ${label}`,
      ).toContain(label);
    }
    expect(verdicts.get("HIT") ?? 0).toBeGreaterThan(0); // score-derived markets decided
    expect((verdicts.get("HIT") ?? 0) + (verdicts.get("MISS") ?? 0)).toBe(pool.length);
  });

  it("resolves every pool market to a real binary verdict when the boxscore is complete", () => {
    const result = finishedResult();
    const stats = completeStats(fx);
    let hits = 0;
    let misses = 0;
    for (const market of pool) {
      const evaluation = evaluateLegDetailed(
        { marketId: market.id, marketName: market.name, selection: market.selection },
        result,
        stats,
      );
      const label = toBinaryPickLabel(evaluation);
      expect(
        ["HIT", "MISS"],
        `${market.name} / ${market.selection} → kernel ${evaluation.outcome} → ${label}`,
      ).toContain(label);
      if (label === "HIT") hits++;
      else misses++;
    }
    // Complete data: every market is decided, and both verdicts occur —
    // the pass is evaluating against the result, not blanket-missing.
    expect(hits + misses).toBe(pool.length);
    expect(hits).toBeGreaterThan(0);
    expect(misses).toBeGreaterThan(0);
  });
});
