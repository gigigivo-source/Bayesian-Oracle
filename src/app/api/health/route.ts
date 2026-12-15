import { findMissingDatabaseColumns } from "@/db/health";

export const dynamic = "force-dynamic";

const HEALTH_HEADERS = { "Cache-Control": "no-store" };

export async function GET() {
  try {
    const missing = await findMissingDatabaseColumns();
    if (missing.length > 0) {
      const columns = missing.map(({ table_name, column_name }) => `${table_name}.${column_name}`);
      console.error(`[health] Database schema is not ready; missing: ${columns.join(", ")}`);
      return Response.json({ ok: false }, { status: 503, headers: HEALTH_HEADERS });
    }

    return Response.json({ ok: true }, { headers: HEALTH_HEADERS });
  } catch (error) {
    const code =
      error !== null && typeof error === "object" && "code" in error &&
      typeof error.code === "string"
        ? error.code
        : "unknown";
    // Keep connection details and SQL errors out of the public health response/log.
    console.error(`[health] Database readiness check failed (${code})`);
    return Response.json({ ok: false }, { status: 503, headers: HEALTH_HEADERS });
  }
}
