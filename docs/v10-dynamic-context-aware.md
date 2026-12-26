# V10 — Dynamic Context-Aware Ensemble

## Status

**Experimental only; V10 is not champion-qualified. V6, V8, and V9 are unchanged.**

The final frozen protocol is `v10-dynamic-context-aware-2`. It uses a regularized multinomial logistic meta-model over causal context features and full **0/10/20 EV** (miss / outcome-only / exact), with an exact-score non-inferiority guardrail and a **V8 50/50 fallback**.

The non-EPL gate did not approve the dynamic meta-model. Consequently the frozen artifact disables it and uses the V8 0.5 pick on every exam row. The resulting diagnostic therefore matches V8 exactly; it is not evidence of dynamic-model performance.

## Frozen protocol and implementation

- `src/lib/backtest/v10Protocol.ts` — frozen folds, feature list, weight/L2 grids, guardrail, fallback, and exam gates.
- `src/lib/backtest/v10MetaModel.ts` — causal context extraction, scaling, L2 multinomial logistic fitting, and normalized 0/10/20 probabilities.
- `src/lib/backtest/v10Ensemble.ts` — pre-result candidate bundles, dynamic-weight selection, exact-score guardrail, and V8 0.5 fallback.
- `src/lib/backtest/v10Training.ts` — labels are constructed only after candidate predictions.
- `src/lib/backtest/v10Pipeline.ts` — non-EPL meta-validation selection, approval gate, and tamper-evident frozen artifact hashing.
- `src/lib/backtest/v10Replay.ts` — paired V6/V8/V10 scoring with **20 exact / 10 outcome-only / 0 miss**.
- `scripts/backtest-v10-no-cheat.ts` — separate training-only and frozen-exam phases.

The six context features are xG gap, total xG, bookmaker maximum probability, normalized market entropy, V6/ML outcome agreement, and V6/ML outcome total variation. They use prior-match xG, decision-time markets, and out-of-sample base predictions. Closing odds and current/final-match xG are not causal inputs.

The meta-train base fits are rolling: each fold uses only inner-train plus earlier folds. Meta-validation is later and non-EPL only. The final NB base refit uses all eligible non-EPL development rows after selection; no EPL row is used for fitting or selection.

## Non-EPL training and selection

Training archive: `data/historical/phase10/merged-historical-xg.json.gz`.

| Check | Result |
|---|---:|
| Opposite-league fixtures excluded | 760 |
| Eligible non-EPL fixtures | 2,645 |
| Inner train | 572 |
| Meta-train | 1,205 |
| Rolling meta-train cutoffs | 2020-06-01, 2020-12-01 UTC |
| Meta-validation | 868 |
| Skipped for unavailable causal features/market | 146 |
| Causal observations checked | 26,450 |
| Final non-EPL fit rows | 2,645 |
| EPL rows in training dataset | 0 |

All three L2 candidates converged, but none passed both the points and exact-score gates on the 868-row meta-validation fold:

| L2 | V10 points | V8 points | Exact-rate difference | Paired V10−V8 mean points | 95% CI |
|---:|---:|---:|---:|---:|---:|
| 0.1 | 5,550 | 5,640 | −1.036866 pp | −0.103687 | [−0.202064, −0.005310] |
| 1 | 5,550 | 5,640 | −1.036866 pp | −0.103687 | [−0.202064, −0.005310] |
| 10 | 5,560 | 5,640 | −0.921659 pp | −0.092166 | [−0.182456, −0.001875] |

Thus `selectedL2Lambda=null`, `dynamicApproved=false`, and the meta-model is disabled. The frozen artifact is `/tmp/v10-frozen-pipeline.json`, with pipeline SHA-256 `0f82e5c1cd45bdcf8fec589b7e9ab2c653699237e737dce36c0a2db66d193d48`.

An initial single-base meta-train audit was replaced before any EPL exam scoring because it did not implement the rolling-fold design. Its reports are retained as `/tmp/v10-training-report-initial-single-base.json` and `/tmp/v10-frozen-pipeline-initial-single-base.json`; they are not the final artifact.

## 2023–24 archive determination

The pinned sources are complete at the raw fixture/shot join level:

- Football-data CSV: **380 fixtures**, **380 results**, and decision odds for **380/380** fixtures. Its Git blob ID is `b63e81bda5df287c88a082063c105a1b84896093`.
- Understat shot file: **96,715 rows**, including **380 season-2023 games / 10,524 shots**. Its Git blob ID is `79b25a15da118b8633ffe16f3d0fdd8906ed50a2`.
- The opt-in promoted-club mapping resolved Understat team `256` as Luton only after a complete fixture/date/score join: **38/38 games and 38/38 score matches**, with zero join failures.

However, the archive is **not complete under the frozen causal-xG policy**. A 2023–24-only build has **349/380** fixtures with the required prior-match snapshots. Adding 2021–22 and 2022–23 strictly as history improves this to **374/380**. All 380 fixtures have a valid decision market, but these six have no eligible Understat snapshot:

| Fixture | Reason |
|---|---|
| Brighton vs Luton, 2023-08-12 | Luton lacks three prior EPL matches in the pinned history |
| Sheffield United vs Crystal Palace, 2023-08-12 | Sheffield United lacks three prior EPL matches in the pinned history |
| Nottingham Forest vs Sheffield United, 2023-08-18 | Same Sheffield United history gap |
| Chelsea vs Luton, 2023-08-25 | Same Luton history gap |
| Sheffield United vs Manchester City, 2023-08-27 | Same Sheffield United history gap |
| Luton vs West Ham, 2023-09-01 | Same Luton history gap |

No rows were silently filled or dropped to manufacture a complete exam. Per the requested fallback rule, the 2021–22/2022–23 archive is used only as a **same-holdout diagnostic**, not as a new independent exam.

Audit artifacts:

- `/tmp/v10-understat-audit-2324.json`
- `/tmp/v10-understat-audit-2122-2223-2324.json`
- `/tmp/v10-epl-2324-only-manifest.json`
- `/tmp/v10-epl-2122-2223-2324-history-manifest.json`
- `/tmp/v10-market-coverage-2324.json`

## Same-holdout diagnostic

Archive: `/tmp/v8-fresh-epl-2122-2223.json.gz` (2021–22 and 2022–23 EPL). This archive was already used for V8/V9; it is not relabelled as fresh.

- **721 identical eligible rows**; 39 skipped for unavailable causal features or decision markets.
- **7,210 causal team observations** checked.
- Frozen pipeline verified before the holdout read; `holdoutReadAfterFreeze=true` and `eplRowsInTrainingDataset=0`.
- V10 fallback count: **721/721**; dynamic weight counts: **0.50 = 721**.

| Arm | Points | Exact | Outcome-only | Misses | Correct outcomes | OHR | Exact rate |
|---|---:|---:|---:|---:|---:|---:|---:|
| V6 | 4,620 | 67 | 328 | 326 | 395 | 54.7850% | 9.2926% |
| V8 | **4,830** | **79** | **325** | **317** | **404** | **56.0333%** | **10.9570%** |
| V10 (fallback) | **4,830** | **79** | **325** | **317** | **404** | **56.0333%** | **10.9570%** |

V10−V8 is **0 points**, with paired mean **0**, 95% CI **[0, 0]**, and p=**1**. V10−V6 is **+210 points**, but its paired 95% CI is **[−0.007714, 0.590239]**, p=**0.056195**, so it does not establish significance. The same-holdout massive-margin requirement (mean V10−V8 ≥0.50 with a zero-excluding 95% CI) fails. Therefore `champion=false`, `statisticalSignificanceEstablished=false`, and `overfittingResistanceEstablished=false`.

The full scored report is `/tmp/v10-report.json`; the training report is `/tmp/v10-training-report.json`.

## Reproduction

Training-only phase (no holdout argument):

```bash
npx tsx scripts/backtest-v10-no-cheat.ts \
  --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
  --pipeline-out=/tmp/v10-frozen-pipeline.json \
  --json-out=/tmp/v10-training-report.json
```

Frozen same-holdout diagnostic:

```bash
npx tsx scripts/backtest-v10-no-cheat.ts \
  --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
  --frozen-pipeline=/tmp/v10-frozen-pipeline.json \
  --holdout-archive=/tmp/v8-fresh-epl-2122-2223.json.gz \
  --exam-type=same-holdout \
  --json-out=/tmp/v10-report.json
```

The archive-preparation tool accepts `--allow-inferred-teams` only for the explicitly audited promoted-club mapping; every target fixture must still pass the complete date/team/score join. The default V8 behavior is unchanged.

## Validation

- TypeScript typecheck: passed.
- Focused ESLint: passed (the Python file is ignored by the TypeScript ESLint configuration; `py_compile` passed).
- Focused V10/V8/V9 tests: **5 files, 14 tests passed**.
- Full suite: **1,797 passed, 1 failed, 3 skipped**; five failed suites retain the known ESPN/httpClient baseline issue. Log: `/tmp/v10-full-vitest.log`.
