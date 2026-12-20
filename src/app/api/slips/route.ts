import { randomUUID } from "node:crypto";
import { db } from "@/db";
import { accumulatorPerformance, savedSlips } from "@/db/schema";
import { and, desc, eq, inArray } from "drizzle-orm";
import { asNumber, asRecord } from "@/lib/data/sources/shared";
import { requireAppAuth } from "@/lib/apiAuth";
import { fetchScoreboard, fetchSummary, type FixtureLite, type MatchSummary } from "@/lib/espn";
import { canCapturePreMatchForecast } from "@/lib/performance/provenance";
import { ALL_RANKING_MODES, type RankingMode } from "@/lib/engine/selector";
import { bookmakerQuoteForMarket, type BookmakerOdds } from "@/lib/engine/value";
import { commonBookmakerName, hasCommonBookmakerQuoteProvenance } from "@/lib/engine/accumulatorPricing";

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

function bookmakerOddsFromSummary(summary: MatchSummary | null): BookmakerOdds | null {
  const odds = summary?.odds;
  if (!odds) return null;
  return {
    provider: odds.provider ?? "",
    homeML: odds.homeML ?? undefined,
    drawML: odds.drawML ?? undefined,
    awayML: odds.awayML ?? undefined,
    overUnder: odds.overUnder ?? undefined,
    overOdds: odds.overOdds ?? undefined,
    underOdds: odds.underOdds ?? undefined,
    doubleChance: odds.doubleChance,
    doubleChanceProvider: odds.doubleChanceProvider,
  };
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
        const verifiedBookQuote = hasCommonBookmakerQuoteProvenance(slip.picks, slip.trackingKey);
        return {
          ...slip,
          priceProvenance: verifiedBookQuote ? "verified_book" : "unverified",
          effectiveOdds: verifiedBookQuote && audit && (audit.status === "won" || audit.status === "void")
            ? audit.combinedOdds
            : null,
          actualReturn: verifiedBookQuote ? audit?.returnAmount ?? null : null,
          pnl: verifiedBookQuote ? audit?.pnl ?? null : null,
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
    marketName: string;
    selection: string;
    hitRate: number;
    bookOdds: number;
    bookProvider: string;
  }> = [];
  let combinedProbFallback = 1;
  let rankingMode: RankingMode | null = null;
  const submittedBookmakers: string[] = [];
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

    const marketName = typeof pick.marketName === "string" ? pick.marketName.trim() : "";
    const selection = typeof pick.selection === "string" ? pick.selection.trim() : "";
    const oddsSource = pick.oddsSource;
    const bookProvider = typeof pick.bookProvider === "string" ? pick.bookProvider.trim() : "";
    // A fair price or model fallback is not an executable bookmaker quote.
    // Require explicit book provenance here; the price and provider are
    // rechecked against the current server-side summary before persistence.
    const bookOdds = oddsSource === "book" ? asNumber(pick.bookOdds) : null;
    const hitRate = asNumber(pick.hitRate);
    if (
      !marketName || !selection || !bookProvider || bookOdds === null || bookOdds <= 1 ||
      hitRate === null || hitRate < 0 || hitRate > 1
    ) {
      return badRequest("Each tracked leg needs a direct bookmaker quote, provider, market, selection, and valid probability");
    }
    submittedBookmakers.push(bookProvider);

    combinedProbFallback *= hitRate;
    picks.push({
      ...pick,
      fixtureId,
      leagueSlug,
      date: day,
      rankingMode: mode,
      marketName,
      selection,
      bookOdds,
      bookProvider,
      odds: bookOdds,
      oddsSource: "book",
      hitRate,
    });
  }

  if (commonBookmakerName(submittedBookmakers) === null) {
    return badRequest("All accumulator legs must use the same named bookmaker, not an aggregator or placeholder source");
  }

  const providedCombinedOdds = data.combinedOdds === undefined ? null : asNumber(data.combinedOdds);
  const providedCombinedProb = data.combinedProb === undefined ? null : asNumber(data.combinedProb);
  if (data.combinedOdds !== undefined && (providedCombinedOdds === null || providedCombinedOdds <= 1)) {
    return badRequest("Invalid combinedOdds");
  }
  if (
    data.combinedProb !== undefined &&
    (providedCombinedProb === null || providedCombinedProb <= 0 || providedCombinedProb > 1)
  ) {
    return badRequest("Invalid combinedProb");
  }

  const combinedProb = providedCombinedProb ?? combinedProbFallback;
  if (!Number.isFinite(combinedProb) || combinedProb <= 0 || combinedProb > 1) {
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
    const confirmedFixtures = new Map<string, FixtureLite>();

    for (const pick of picks) {
      const fixtures = fixturesByRequest.get(`${pick.leagueSlug}|${pick.date}`) ?? [];
      const fixture = fixtures.find((candidate) => candidate.id === pick.fixtureId);
      if (
        !fixture ||
        fixture.date.slice(0, 10) !== pick.date ||
        // User-submitted slip confirmation ("upcoming fixture"), not an oracle
        // lock capture — the 12-hour official window does not apply here.
        !canCapturePreMatchForecast(fixture.state, fixture.date, Date.now(), { windowMs: null })
      ) {
        return Response.json(
          { error: "Every slip leg must be confirmed by ESPN as a future pre-kickoff fixture." },
          { status: 409 },
        );
      }
      confirmedFixtures.set(fixture.id, fixture);
    }

    // Re-fetch the quote server-side. A client cannot convert a fair price into
    // a bookmaker price by changing `oddsSource` or posting its own numbers.
    const summaries = new Map<string, MatchSummary | null>();
    await Promise.all([...confirmedFixtures.values()].map(async (fixture) => {
      summaries.set(fixture.id, await fetchSummary(fixture.leagueSlug, fixture.id).catch(() => null));
    }));

    const trustedPicks: Array<Record<string, unknown>> = [];
    let combinedOdds = 1;
    for (const pick of picks) {
      const fixture = confirmedFixtures.get(pick.fixtureId);
      if (!fixture) {
        return Response.json({ error: "Confirmed fixture was lost during quote validation." }, { status: 409 });
      }
      const bookmakerOdds = bookmakerOddsFromSummary(summaries.get(fixture.id) ?? null);
      const quote = bookmakerQuoteForMarket(
        { name: pick.marketName, selection: pick.selection },
        bookmakerOdds,
        fixture.home.name,
        fixture.away.name,
      );
      if (
        !quote ||
        commonBookmakerName([quote.provider, pick.bookProvider]) === null ||
        Math.abs(quote.decimalOdds - pick.bookOdds) > 1e-6
      ) {
        return Response.json(
          { error: "A bookmaker price or provider is unavailable or has changed. Refresh the accumulator before tracking it." },
          { status: 409 },
        );
      }
      combinedOdds *= quote.decimalOdds;
      if (!Number.isFinite(combinedOdds)) return badRequest("Combined bookmaker odds overflowed");

      // Replace all client-provided fixture and quote fields with the trusted
      // current provider record. Preserve fairOdds as a separate model field.
      trustedPicks.push({
        ...pick,
        fixtureId: fixture.id,
        eventId: fixture.id,
        leagueSlug: fixture.leagueSlug,
        league: fixture.leagueName,
        date: fixture.date,
        matchLabel: `${fixture.home.name} vs ${fixture.away.name}`,
        odds: quote.decimalOdds,
        bookOdds: quote.decimalOdds,
        oddsSource: "book",
        bookProvider: quote.provider,
        rankingMode,
      });
    }

    const displayedCombinedOdds = Math.round((combinedOdds + Number.EPSILON) * 100) / 100;
    if (providedCombinedOdds !== null && Math.abs(providedCombinedOdds - displayedCombinedOdds) > 1e-6) {
      return Response.json(
        { error: "Combined bookmaker price does not match the verified leg quotes. Refresh the accumulator." },
        { status: 409 },
      );
    }
    if (Math.abs(combinedProb - combinedProbFallback) > 1e-8) {
      return Response.json({ error: "Combined probability does not match the submitted legs." }, { status: 400 });
    }

    await db.insert(savedSlips).values({
      name,
      slipType,
      trackingKey: `book-v1:manual:${randomUUID()}`,
      picks: trustedPicks,
      combinedOdds,
      combinedProb: combinedProbFallback,
      stake: stake === undefined ? undefined : stake,
      status: "pending",
      rankingMode,
      isPreMatch: true,
    });
    return Response.json({ success: true, rankingMode, isPreMatch: true, combinedOdds });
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
