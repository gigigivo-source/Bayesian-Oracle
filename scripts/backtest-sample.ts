import {
  createMockedBacktestDataset,
  syntheticDemoPredictionAdapter,
} from "../src/lib/backtest/sample";
import { runBacktest } from "../src/lib/backtest/replay";

async function main(): Promise<void> {
  const report = await runBacktest(createMockedBacktestDataset(100), {
    prediction_adapter: syntheticDemoPredictionAdapter,
  });

  console.log("SYNTHETIC MECHANICS DEMO — NOT LIVE ORACLE PROFITABILITY EVIDENCE");
  console.log(JSON.stringify({
    dataset: "100 locally generated synthetic fixtures",
    prediction_mode: report.prediction_mode,
    fixture_count: report.fixture_count,
    oracle_requests: report.oracle_requests,
    fixtures_with_qualified_picks: report.fixtures_with_qualified_picks,
    qualified_picks: report.qualified_picks,
    unsettled_qualified_picks: report.unsettled_qualified_picks,
    financials: report.financials,
  }, null, 2));
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
