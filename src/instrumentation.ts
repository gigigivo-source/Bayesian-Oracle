/**
 * Next.js server instrumentation. The worker is deliberately opt-in outside
 * production, and edge runtimes never start a Node/Postgres timer.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_PHASE === "phase-production-build") return;
  if (process.env.NEXT_RUNTIME === "edge") return;
  const explicit = (process.env.SETTLEMENT_WORKER_ENABLED ?? "").trim();
  if (explicit === "0") return;
  if (explicit !== "1" && process.env.NODE_ENV !== "production") return;

  try {
    const { startSettlementWorker } = await import("@/lib/settlement/worker");
    startSettlementWorker({ unref: true });
  } catch (error) {
    // A missing database or an unavailable worker must not prevent the web
    // server from starting; the existing cron remains the fallback.
    console.error("[settlement-worker] instrumentation start failed:", error);
  }
}
