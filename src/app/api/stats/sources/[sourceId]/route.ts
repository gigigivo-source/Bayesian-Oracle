import { requireAppAuth } from "@/lib/apiAuth";
import { fetchWithTimeout } from "@/lib/data/http";
import { ORACLE_DATA_FEEDS, type OracleDataFeed } from "@/lib/data/oracleSourceCatalog";
import { getOracleCanonicalSourceHandler } from "@/lib/data/sources/canonical";
import type { SourceContext } from "@/lib/data/sources/context";
import type { MatchStatsQuery } from "@/lib/data/types";

export const dynamic = "force-dynamic";
export const maxDuration = 5;
const MAX_REQUEST_BYTES = 32_000;
const MAX_SOURCE_TIMEOUT_MS = 3_000;

interface RouteParams {
  sourceId: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseMatch(value: unknown): MatchStatsQuery | null {
  if (!isRecord(value)) return null;
  const required = ["leagueSlug", "eventId", "homeTeam", "awayTeam", "date"] as const;
  if (required.some((key) => typeof value[key] !== "string" || !(value[key] as string).trim())) return null;
  if (required.some((key) => (value[key] as string).length > 256)) return null;
  const state = value.state;
  if (state !== undefined && state !== null && state !== "pre" && state !== "in" && state !== "post") return null;
  return {
    leagueSlug: (value.leagueSlug as string).trim(),
    eventId: (value.eventId as string).trim(),
    homeTeam: (value.homeTeam as string).trim(),
    awayTeam: (value.awayTeam as string).trim(),
    date: (value.date as string).trim(),
    ...(state !== undefined ? { state: state as MatchStatsQuery["state"] } : {}),
  };
}

function parseQuery(value: unknown): Record<string, string | number | boolean | null> | undefined | null {
  if (value === undefined) return undefined;
  if (!isRecord(value) || Object.keys(value).length > 32) return null;
  const parsed: Record<string, string | number | boolean | null> = {};
  for (const [key, field] of Object.entries(value)) {
    if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(key)) return null;
    if (field !== null && typeof field !== "string" && typeof field !== "number" && typeof field !== "boolean") return null;
    if (typeof field === "string" && field.length > 512) return null;
    if (typeof field === "number" && !Number.isFinite(field)) return null;
    parsed[key] = field as string | number | boolean | null;
  }
  return parsed;
}

function statusCode(status: string): number {
  switch (status) {
    case "ok":
    case "no-data": return 200;
    case "not-configured": return 503;
    case "not-applicable": return 422;
    case "invalid-request": return 400;
    case "upstream-error": return 502;
    default: return 500;
  }
}

function sourceContext(sourceId: string): SourceContext {
  return {
    http: (url, options) => fetchWithTimeout(url, {
      ...options,
      timeoutMs: Math.min(options?.timeoutMs ?? MAX_SOURCE_TIMEOUT_MS, MAX_SOURCE_TIMEOUT_MS),
    }),
    env: (name) => (process.env[name] ?? "").trim(),
    timeoutMs: MAX_SOURCE_TIMEOUT_MS,
    now: Date.now,
    log: (message) => console.log(`[oracle:${sourceId}] ${message}`),
    reportRateLimit: () => undefined,
    reportFailure: () => undefined,
    reportMeasurementBasis: () => undefined,
  };
}

export async function POST(req: Request, ctx: { params: Promise<RouteParams> }) {
  const denied = requireAppAuth(req);
  if (denied) return denied;

  const { sourceId } = await ctx.params;
  const handler = getOracleCanonicalSourceHandler(sourceId);
  if (!handler) {
    return Response.json({ error: "Unknown Oracle source ID." }, { status: 404 });
  }

  const contentLength = Number(req.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
    return Response.json({ error: "Request body is too large." }, { status: 413 });
  }
  const rawBody = await req.text();
  if (new TextEncoder().encode(rawBody).byteLength > MAX_REQUEST_BYTES) {
    return Response.json({ error: "Request body is too large." }, { status: 413 });
  }

  let body: unknown;
  try {
    body = JSON.parse(rawBody);
  } catch {
    return Response.json({ error: "Expected a JSON request body." }, { status: 400 });
  }
  if (!isRecord(body) || typeof body.feed !== "string" ||
    !(ORACLE_DATA_FEEDS as readonly string[]).includes(body.feed)) {
    return Response.json({ error: "A registered feed name is required." }, { status: 400 });
  }
  const feed = body.feed as OracleDataFeed;
  if (!handler.feeds.includes(feed)) {
    return Response.json({ error: "This source is not assigned to the requested feed." }, { status: 422 });
  }

  const match = body.match === undefined ? undefined : parseMatch(body.match);
  if (body.match !== undefined && !match) {
    return Response.json({ error: "Invalid match query." }, { status: 400 });
  }
  if (feed === "canonical-match-stats" && !match) {
    return Response.json({ error: "Canonical match-stat handlers require a match query." }, { status: 400 });
  }
  const query = parseQuery(body.query);
  if (query === null) {
    return Response.json({ error: "Query parameters must be a flat object of primitive values." }, { status: 400 });
  }

  const result = await handler.fetch({
    feed,
    ...(match ? { match } : {}),
    ...(query ? { query } : {}),
    ...(feed === "canonical-match-stats" ? { context: sourceContext(sourceId) } : {}),
  });
  return Response.json(result, {
    status: statusCode(result.status),
    headers: { "cache-control": "no-store" },
  });
}
