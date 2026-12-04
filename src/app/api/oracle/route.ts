import { runEngine } from "@/lib/engine";
import type { PredictInput } from "@/lib/engine/types";
import { requireAppAuth } from "@/lib/apiAuth";

export const dynamic = "force-dynamic";

/**
 * Bounded, not unlimited. `runEngine` is pure CPU with no network I/O, so the
 * cost per call is fixed — but it is unauthenticated, so an uncapped route is
 * still a trivially loopable way to burn worker time.
 */
export const maxDuration = 30;

/* ─── What this route actually is ─────────────────────────────────────────────
 *
 * It is NOT a prediction. `runEngine` builds every input from a hash of the
 * request string (`lib/engine/context.ts:98-147`):
 *
 *   · attack / defense  — `0.95 + r()*1.45`, `0.70 + r()*0.90`   (:59-60)
 *   · referee           — picked from REFEREES[]                (:141)
 *   · weather           — picked from WEATHER[]                 (:142)
 *   · injuries          — picked from INJURY_POOL[]             (:130-134)
 *   · kickoff time      — `12 + floor(r()*8)`                    (:136)
 *   · "data completeness" — `55 + r()*44`, i.e. a RANDOM NUMBER  (:122)
 *
 * The same fixture entered as "Manchester City" / "Manchester City FC" /
 * "Man City" produces three unrelated sets of numbers, because the seed is the
 * literal string. Real fixture data that the app has already fetched is never
 * consulted.
 *
 * The route is kept — historical comparison still has value — but it is
 * labelled on every response so a consumer can never mistake it for analysis.
 * ─────────────────────────────────────────────────────────────────────────── */

const SIMULATION_WARNING =
  "This engine uses simulated/fabricated inputs for demonstration purposes " +
  "only. Team strength, referee, weather, injuries and kickoff time are " +
  "derived from a hash of the match string, not from real data. Do not use " +
  "for real predictions or betting decisions.";

/* ─── Rate limit ─────────────────────────────────────────────────────────────
 *
 * 5 requests / 60 s per client. In-memory and per-instance: it resets on a
 * cold start and does not coordinate between serverless instances, so it is a
 * spam damper, not a security control. That is proportionate here — the route
 * has no side effects beyond an optional audit row and no network I/O.
 * ─────────────────────────────────────────────────────────────────────────── */

const RATE_LIMIT_MAX = 5;
const RATE_LIMIT_WINDOW_MS = 60_000;
const rateBuckets = new Map<string, number[]>();

/** Client identity for the limit. Falls back to a single shared bucket. */
function clientKey(req: Request): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0]!.trim();
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

/** Returns the seconds to wait when over the limit, else null. */
function rateLimited(key: string, nowMs: number): number | null {
  const recent = (rateBuckets.get(key) ?? []).filter((t) => nowMs - t < RATE_LIMIT_WINDOW_MS);
  if (recent.length >= RATE_LIMIT_MAX) {
    const retryAfterMs = RATE_LIMIT_WINDOW_MS - (nowMs - recent[0]!);
    rateBuckets.set(key, recent);
    return Math.max(1, Math.ceil(retryAfterMs / 1000));
  }
  recent.push(nowMs);
  rateBuckets.set(key, recent);

  // Opportunistic sweep so a long-lived process cannot grow unbounded.
  if (rateBuckets.size > 1000) {
    for (const [k, times] of rateBuckets) {
      if (times.every((t) => nowMs - t >= RATE_LIMIT_WINDOW_MS)) rateBuckets.delete(k);
    }
  }
  return null;
}

function validate(body: Partial<PredictInput>): string | null {
  if (!body.match || !/\s+vs\s+/i.test(body.match)) {
    return "MATCH must be in the form '[TEAM] vs [TEAM]'.";
  }
  const [h, a] = body.match.split(/\s+vs\s+/i);
  if (!h?.trim() || !a?.trim()) return "Both team names are required.";
  if (!body.league?.trim())     return "LEAGUE is required.";
  if (!body.date || !/^\d{4}-\d{2}-\d{2}$/.test(body.date)) {
    return "DATE must be in YYYY-MM-DD format.";
  }
  return null;
}

export async function POST(req: Request) {
  const denied = requireAppAuth(req);
  if (denied) return denied;
  const retryAfter = rateLimited(clientKey(req), Date.now());
  if (retryAfter !== null) {
    return Response.json(
      {
        error: "Too many requests. This simulation endpoint is limited to " +
          `${RATE_LIMIT_MAX} requests per minute.`,
        retryAfter,
        isSimulation: true,
        warning: SIMULATION_WARNING,
      },
      { status: 429, headers: { "Retry-After": String(retryAfter) } },
    );
  }

  let body: Partial<PredictInput>;
  try {
    body = await req.json() as Partial<PredictInput>;
  } catch {
    return Response.json({ error: "Invalid JSON body." }, { status: 400 });
  }

  const err = validate(body);
  if (err) return Response.json({ error: err }, { status: 400 });

  const input: PredictInput = {
    auto:   body.auto ?? true,
    match:  body.match!.trim(),
    league: body.league!.trim(),
    date:   body.date!,
  };

  const result = runEngine(input);

  // ── NOT PERSISTED ─────────────────────────────────────────────────────────
  // This route used to INSERT its output into the `predictions` table, the same
  // table /api/match writes real, data-grounded predictions to. That made the
  // fabrication indistinguishable from analysis at the storage layer:
  // /api/predictions returns a mixed list of real and invented rows with no
  // marker separating them, ordered only by recency.
  //
  // The row is no longer written. Nothing in the app reads this route's output
  // (it has no UI caller), and `simulationOnly` records the intent at the
  // response layer. Restoring storage would need a dedicated column or table so
  // a simulation can never be counted alongside real predictions.
  // ─────────────────────────────────────────────────────────────────────────
  return Response.json(
    {
      ...result,
      isSimulation: true,
      simulationOnly: true,
      engine: "legacy-oracle-hash-simulator",
      warning: SIMULATION_WARNING,
      fabricatedFields: [
        "teamStrength", "referee", "weather", "injuries", "kickoffTime", "dataCompletenessScore",
      ],
    },
    { headers: { "Cache-Control": "no-store", "X-Simulation": "true" } },
  );
}
