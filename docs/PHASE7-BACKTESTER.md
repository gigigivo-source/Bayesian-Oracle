# Phase 7 — Backtester (paper-trading replay)

## Offline replay contract

`src/lib/backtest/replay.ts` accepts three local collections: pre-match fixtures, odds quotes, and final results. `ingestHistoricalDataset` validates their IDs, timestamps, scores, quote prices, and result references; `ingestHistoricalJsonFiles` also accepts the common `fixtures.json` / `odds.json` / `results.json` file layout.

Each fixture carries an explicit `prediction_at` and `kickoff_at`. Historical stats and `decision` quotes must be available by the prediction cutoff. `closing` quotes must be timestamped after that cutoff and before kickoff. The prediction callback receives only the pre-match fixture, orchestrator output, and cutoff-eligible decision prices; it never receives a result or closing price.

For each fixture the replay calls the existing `oracleOrchestrator` with a local-only adapter that converts the fixture's historical averages to canonical observations. It does not call providers or fetch live data. The normal path then calls the existing synchronous `runOracle` in `pre` state. The optional `prediction_adapter` exists only to make isolated tests and synthetic mechanics demos deterministic; its output is still filtered by both match-level and pick-level `betting-qualified` status.

Local observations retain `fetch_method: "local_dataset"`. They are not upgraded to trusted live/Python provenance, so a synthetic/local dataset cannot manufacture betting approval. A run with no Betting-Qualified pick has no settled bets and reports ROI/yield as `null`, not zero.

## Settlement and financial definitions

- Only a pick marked `betting-qualified` both on the match and on the pick is considered.
- `src/lib/settlement/evaluate.ts` settles supported markets from actual scores and supplied result boxscores. Missing or unsupported result data is left unsettled, never guessed.
- A settled bet requires both a decision quote and a closing quote for the same market selection and sportsbook (or the same feed when the book is unidentified).
- Unit stake is flat by default. A win is paid at the **decision/entry** decimal price; a loss loses its stake; a push returns the stake. Closing odds are used for CLV, not as the bet's payout price.
- ROI and Yield are both net profit divided by total flat stake, expressed as percentages; with this flat-stake policy they are equal by definition. Both are `null` when no bets settle.
- Odds-based CLV is `(decision odds / closing odds - 1) × 100`. Positive means the decision price was higher than the same-book closing price. Mean CLV uses qualified picks with comparable decision and closing quotes, even if a later missing result prevents settlement.

## Synthetic mechanics report

Reproduce with `npx tsx scripts/backtest-sample.ts`. The sample creates 100 local fixtures and quotes and uses an explicitly synthetic prediction adapter to exercise the settlement/metrics pipeline.

> **Synthetic mechanics demo only — not live Oracle performance or evidence of profitability.** The pick stream and outcomes are deliberately generated for demonstration; it is not a historical, independently verified betting record.

| Measure | Mock result |
|---|---:|
| Fixtures / local orchestrator requests | 100 / 100 |
| Synthetic qualified picks / settled bets | 100 / 100 |
| Wins / losses / pushes | 55 / 45 / 0 |
| Flat stake | 100 units |
| Net profit at the 2.10 decision odds | +15.5 units |
| ROI / Yield | +15.5% / +15.5% |
| Mean odds-based CLV | +5% (100 quotes) |

This sample is solely a deterministic check of mechanics. It must not be represented as a live Oracle profitability finding.
