import { db } from "@/db";
import { accumulatorPerformance, savedSlips } from "@/db/schema";
import { and, desc, eq, inArray } from "drizzle-orm";
import { asNumber, asRecord } from "@/lib/data/sources/shared";
import { requireAppAuth } from "@/lib/apiAuth";
import { fetchScoreboard, type FixtureLite } from "@/lib/espn";
import { canCapturePreMatchForecast } from "@/lib/performance/provenance";
import { ALL_RANKING_MODES, type RankingMode } from "@/lib/engine/selector";

export const dynamic = "force-dynamic";

const SLIP_TYPES = new Set(["highhit", "value"]);
// The operator may cancel/delete a pending slip, but settlement outcomes are
// written only by the shared accumulator settlement path.
const MANUAL_SLIP_STATUSES = new Set(["void"]);

function badRequest(error: string): Response {
  return Response.json({ error }, { status: 400 });
}

function knownRankingMode(value: unknown): RankingMode | null {
  const mode = typeof value === "string" ? value.trim().toUpperCase() : "";
  return (ALL_RANKING_MODES as string[]).includes(mode) ? mode as RankingMode : null;
}

function dayFrom(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const day = value.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const parsed = new Date(`${day}T00:00:00.000Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === day ? day : null;
}

function serverError(label: string, err: unknown): Response {
  console.error(label, err);
  return Response.json({ error: "Database request failed" }, { status: 500 });
}

export async function GET(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  try {
    const slips = await db
      .select()
      .from(savedSlips)
      .orderBy(desc(savedSlips.createdAt))
      .limit(20);
    const auditRows = slips.length > 0
      ? await db.select().from(accumulatorPerformance)
          .where(inArray(accumulatorPerformance.slipId, slips.map((slip) => slip.id)))
      : [];
    const auditBySlipId = new Map(auditRows.map((row) => [row.slipId, row]));
    return Response.json({
      slips: slips.map((slip) => {
        const audit = auditBySlipId.get(slip.id);
        return {
          ...slip,
          effectiveOdds: audit && (audit.status === "won" || audit.status === "void")
            ? audit.combinedOdds
            : null,
          actualReturn: audit?.returnAmount ?? null,
          pnl: audit?.pnl ?? null,
          ...(audit && Array.isArray(audit.legResults) ? { picks: audit.legResults } : {}),
        };
      }),
    });
  } catch (err) {
    return serverError("Slips GET error:", err);
  }
}

export async function POST(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Invalid JSON body");
  }

  const data = asRecord(body);
  if (!data) return badRequest("Invalid request body");

  const picksRaw = data.picks;
  if (!Array.isArray(picksRaw) || picksRaw.length < 2 || picksRaw.length > 12) {
    return badRequest("Need between 2 and 12 picks");
  }

  const picks: Array<Record<string, unknown> & {
    fixtureId: string;
    leagueSlug: string;
    date: string;
    rankingMode: RankingMode;
  }> = [];
  let combinedOddsFallback = 1;
  let combinedProbFallback = 1;
  let rankingMode: RankingMode | null = null;
  const scoreboardRequests = new Map<string, { leagueSlug: string; day: string }>();

  for (const raw of picksRaw) {
    const pick = asRecord(raw);
    if (!pick) return badRequest("Invalid picks");

    // These rows can enter the optional mode-attributed slip ledger, so each
    // leg must identify a known mode and exact future fixture; client labels
    // and rankingMode fallbacks are not trusted as provenance.
    const mode = knownRankingMode(pick.rankingMode);
    const fixtureId = typeof pick.fixtureId === "string"
      ? pick.fixtureId.trim()
      : typeof pick.eventId === "string" ? pick.eventId.trim() : "";
    const leagueSlug = typeof pick.leagueSlug === "string" ? pick.leagueSlug.trim() : "";
    const day = dayFrom(pick.date);
    if (!mode || !fixtureId || !leagueSlug || !day) {
      return badRequest("Each pick needs a known rankingMode, fixtureId, leagueSlug, and valid date");
    }
    if (rankingMode !== null && rankingMode !== mode) {
      return badRequest("All accumulator legs must use the same ranking mode");
    }
    rankingMode = mode;
    scoreboardRequests.set(`${leagueSlug}|${day}`, { leagueSlug, day });

    // Accumulator picks use `fairOdds`; accept the older `odds` and
    // `marketOdds` spellings too, but never fall back to NaN/undefined math.
    const odds = asNumber(pick.odds) ?? asNumber(pick.fairOdds) ?? asNumber(pick.marketOdds);
    const hitRate = asNumber(pick.hitRate);
    if (odds === null || odds <= 0 || hitRate === null || hitRate < 0 || hitRate > 1) {
      return badRequest("Invalid picks");
    }

    combinedOddsFallback *= odds;
    combinedProbFallback *= hitRate;
    picks.push({ ...pick, fixtureId, leagueSlug, date: day, rankingMode: mode, odds, hitRate });
  }

  const providedCombinedOdds = data.combinedOdds === undefined ? null : asNumber(data.combinedOdds);
  const providedCombinedProb = data.combinedProb === undefined ? null : asNumber(data.combinedProb);
  if (data.combinedOdds !== undefined && (providedCombinedOdds === null || providedCombinedOdds <= 0)) {
    return badRequest("Invalid combinedOdds");
  }
  if (
    data.combinedProb !== undefined &&
    (providedCombinedProb === null || providedCombinedProb <= 0 || providedCombinedProb > 1)
  ) {
    return badRequest("Invalid combinedProb");
  }

  const combinedOdds = providedCombinedOdds ?? combinedOddsFallback;
  const combinedProb = providedCombinedProb ?? combinedProbFallback;
  if (
    !Number.isFinite(combinedOdds) || combinedOdds <= 0 ||
    !Number.isFinite(combinedProb) || combinedProb <= 0 || combinedProb > 1
  ) {
    return badRequest("Invalid combined values");
  }

  let name = `Custom ${picks.length}-Fold`;
  if (data.name !== undefined) {
    if (typeof data.name !== "string") return badRequest("Invalid name");
    name = data.name.trim() || name;
  }

  let slipType = "highhit";
  if (data.slipType !== undefined) {
    if (typeof data.slipType !== "string" || !SLIP_TYPES.has(data.slipType)) {
      return badRequest("Invalid slipType");
    }
    slipType = data.slipType;
  }

  let stake: number | null | undefined;
  if (data.stake !== undefined) {
    if (data.stake === null) {
      stake = null;
    } else {
      const parsed = asNumber(data.stake);
      if (parsed === null || parsed < 0) return badRequest("Invalid stake");
      stake = parsed;
    }
  }

  if (!rankingMode) return badRequest("Missing ranking mode");

  try {
    const boards = await Promise.all([...scoreboardRequests.values()].map(async ({ leagueSlug, day }) => {
      const fixtures = await fetchScoreboard(leagueSlug, day.replaceAll("-", "")).catch(() => [] as FixtureLite[]);
      return [`${leagueSlug}|${day}`, fixtures] as const;
    }));
    const fixturesByRequest = new Map(boards);
    const trustedPicks: Array<Record<string, unknown>> = [];

    for (const pick of picks) {
      const day = pick.date;
      const fixtures = fixturesByRequest.get(`${pick.leagueSlug}|${day}`) ?? [];
      const fixture = fixtures.find((candidate) => candidate.id === pick.fixtureId);
      if (
        !fixture ||
        fixture.date.slice(0, 10) !== day ||
        !canCapturePreMatchForecast(fixture.state, fixture.date)
      ) {
        return Response.json(
          { error: "Every slip leg must be confirmed by ESPN as a future pre-kickoff fixture." },
          { status: 409 },
        );
      }

      // Replace client-supplied fixture labels/date/league with the confirmed
      // provider record so the settlement worker is not steered by spoofed data.
      trustedPicks.push({
        ...pick,
        fixtureId: fixture.id,
        eventId: fixture.id,
        leagueSlug: fixture.leagueSlug,
        league: fixture.leagueName,
        date: fixture.date,
        matchLabel: `${fixture.home.name} vs ${fixture.away.name}`,
        rankingMode,
      });
    }

    await db.insert(savedSlips).values({
      name,
      slipType,
      picks: trustedPicks,
      combinedOdds,
      combinedProb,
      stake: stake === undefined ? undefined : stake,
      status: "pending",
      rankingMode,
      isPreMatch: true,
    });
    return Response.json({ success: true, rankingMode, isPreMatch: true });
  } catch (err) {
    return serverError("Slips POST error:", err);
  }
}

export async function PUT(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Invalid JSON body");
  }

  const data = asRecord(body);
  if (!data) return badRequest("Invalid request body");

  const id = asNumber(data.id);
  if (id === null || !Number.isInteger(id) || id <= 0) {
    return badRequest("Invalid id");
  }

  const updates: { status?: string; stake?: number | null } = {};

  if (data.status !== undefined) {
    if (typeof data.status !== "string" || !MANUAL_SLIP_STATUSES.has(data.status)) {
      return badRequest("Only manual cancellation to void is allowed; settlement outcomes are verified automatically.");
    }
    updates.status = data.status;
  }

  if (data.stake !== undefined) {
    if (data.stake === null) {
      updates.stake = null;
    } else {
      const parsed = asNumber(data.stake);
      if (parsed === null || parsed < 0) return badRequest("Invalid stake");
      updates.stake = parsed;
    }
  }

  if (Object.keys(updates).length === 0) {
    return badRequest("Missing status or stake");
  }

  try {
    const updated = await db.update(savedSlips)
      .set(updates)
      .where(and(eq(savedSlips.id, id), eq(savedSlips.status, "pending")))
      .returning({ id: savedSlips.id });
    if (!updated[0]) {
      return Response.json({ error: "Slip is no longer pending; settled records are immutable." }, { status: 409 });
    }
    return Response.json({ success: true });
  } catch (err) {
    return serverError("Slips PUT error:", err);
  }
}
