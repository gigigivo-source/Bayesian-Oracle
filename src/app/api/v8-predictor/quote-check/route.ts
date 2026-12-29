import { NextResponse } from "next/server";
import { checkV8SnapshotQuotes } from "@/lib/v8-causal-snapshot/quoteCheck";

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: "invalid_json" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return NextResponse.json({ error: "invalid_body" }, { status: 400 });
  }
  const input = body as Record<string, unknown>;
  const snapshotId = typeof input.snapshotId === "string" ? input.snapshotId.trim() : "";
  const rawFixtureIds = input.fixtureIds;
  const validFixtureIds = Array.isArray(rawFixtureIds) &&
    rawFixtureIds.length > 0 && rawFixtureIds.length <= 20 &&
    rawFixtureIds.every((id): id is string => typeof id === "string" && id.trim().length > 0);
  const fixtureIds = validFixtureIds ? rawFixtureIds.map((id) => id.trim()) : [];
  if (!snapshotId || snapshotId.length > 200 || fixtureIds.length === 0 ||
      fixtureIds.some((id) => id.length > 300) || new Set(fixtureIds).size !== fixtureIds.length) {
    return NextResponse.json({ error: "invalid_quote_request" }, { status: 400 });
  }
  try {
    const result = await checkV8SnapshotQuotes(snapshotId, fixtureIds);
    if (result.status === "not_found") {
      return NextResponse.json({ error: "snapshot_not_found" }, { status: 404 });
    }
    return NextResponse.json(result);
  } catch (error) {
    console.error("V8 quote check failed", error);
    return NextResponse.json({ error: "quote_unavailable" }, { status: 503 });
  }
}
