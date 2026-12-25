import { config } from "dotenv";

// Match the app's local configuration precedence without printing credentials.
config({ path: ".env.local" });
config({ path: ".env" });

async function main(): Promise<void> {
  if ((process.env.SETTLEMENT_WORKER_ENABLED ?? "").trim() === "0") {
    console.log("[settlement-worker] disabled by SETTLEMENT_WORKER_ENABLED=0");
    return;
  }

  const { startSettlementWorker, stopSettlementWorker } = await import("@/lib/settlement/worker");
  startSettlementWorker({ unref: false });
  console.log("[settlement-worker] started (bounded in-process settlement sweep)");

  function shutdown(): void {
    stopSettlementWorker();
    process.exit(0);
  }

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

void main().catch((error: unknown) => {
  console.error("[settlement-worker] failed to start:", error);
  process.exitCode = 1;
});
