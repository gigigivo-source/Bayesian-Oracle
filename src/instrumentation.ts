/**
 * Next.js server instrumentation. The worker is deliberately opt-in outside
 * production, and edge runtimes never start a Node/Postgres timer.
 */
export async function register(): Promise<void> {
  if (process.env.NEXT_PHASE === "phase-production-build") return;

  // Keep the import inside this literal block. Next.js compiles this file for
  // both Node.js and Edge, and Webpack must not put the Node-only graph in the
  // Edge compilation even when the branch is never executed.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const explicit = (process.env.SETTLEMENT_WORKER_ENABLED ?? "").trim();
    const enabled = explicit === "1" || (explicit !== "0" && process.env.NODE_ENV === "production");

    if (enabled) {
      try {
        const { startSettlementWorker } = await import("@/lib/settlement/worker");
        startSettlementWorker({ unref: true });
      } catch (error) {
        // A missing database or an unavailable worker must not prevent the web
        // server from starting; the existing cron remains the fallback.
        console.error("[settlement-worker] instrumentation start failed:", error);
      }
    }
  }
}
