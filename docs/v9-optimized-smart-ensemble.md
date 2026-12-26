# V9 — Optimized Smart Ensemble

## Status

**Experimental only; V9 is not champion-qualified. V6 and V8 are unchanged.**

V9 used a non-EPL-selected blend of **36% V6 / 64% NB model**. On the same fresh EPL holdout used for V8, V9 scored **4,790 points and 56.4494% OHR**, compared with V8's **4,830 points and 56.0333% OHR** on the identical 721 rows. Thus V9's OHR was numerically higher, but its points were **40 lower**. The paired V9-minus-V8 points interval includes zero. The frozen champion gate failed; no ultimate-champion or production claim is made.

This was a **same-holdout comparison**, not a new independent EPL exam. V8 had already been evaluated on this archive before V9 was constructed. The V9 weight was selected without reading the EPL archive, and the weight was not changed after the V9 result. Any further tuning on this archive would contaminate it; independent confirmation would require a new later archive.

## Frozen protocol

The machine-readable settings are in `src/lib/backtest/v9Protocol.ts` under protocol version `v9-optimized-smart-ensemble-1`.

- Components are the existing V6 hybrid selector and the regularized NB2 goal-count model used by V8.
- Ridge is fixed at **10**, inherited from V8's non-EPL selection. It was not retuned on EPL.
- The V6 weight candidates are **0.00, 0.01, ..., 1.00**; the NB weight is `1 - V6 weight`.
- “Expected Points” in the selection rule means **realized 20/10/0 replay points on non-EPL inner validation**. The model's internal `expectedPoints` field is only a diagnostic and was not the selection target.
- Selection maximizes total realized validation points (equivalent to mean points because every candidate has the same rows). Exact numerical ties choose the weight closest to V8's 0.5, then the lower V6 weight.
- The selected weight is written to a frozen artifact tied to the protocol hash and SHA-256 of the training archive. The exam-phase CLI recomputes selection from non-EPL data and verifies the artifact before opening the EPL archive.
- After selection, the NB model is refit on all eligible non-EPL inner train + validation rows with ridge 10. The selected weight remains fixed.
- V6, V8 (weight 0.5), and V9 are scored on identical rows. There is no Correct Score market inferred from 1X2 odds.

The pre-registered champion gate requires V9 to beat both V6 and V8 on identical rows in points and OHR, and both paired V9-minus-comparator 95% point intervals to exclude zero in favor of V9. Otherwise `champion=false`. This is deliberately stricter than calling a numerical gain a championship.

## Non-EPL isolation and selection

The training archive is `data/historical/phase10/merged-historical-xg.json.gz`.

| Check | Result |
|---|---:|
| Opposite-league fixtures excluded | 760 |
| Eligible non-EPL fixtures | 2,645 |
| Inner train | 572 |
| Inner validation | 2,073 |
| Skipped for unavailable causal features/market | 146 |
| Causal team observations checked | 26,450 |
| EPL rows in training dataset | 0 |
| Inner cutoffs | 2020-01-01 and 2021-06-01 UTC |
| Final non-EPL fit rows | 2,645 |

The training-only phase evaluated all 101 weights against the inner train-fitted model. The selected candidate was:

| V6 weight | NB weight | V9 validation points | V9 OHR |
|---:|---:|---:|---:|
| 0.35 | 0.65 | 13,370 | 53.5456% |
| **0.36 (selected)** | **0.64** | **13,410** | **53.6903%** |
| 0.40 | 0.60 | 13,330 | 53.4491% |
| 0.50 (V8) | 0.50 | 13,310 | 53.4009% |
| 0.65 | 0.35 | 13,170 | 53.0150% |

At the selected weight on the train-only validation model, V9's paired gain over V8 was **+0.048239 points/fixture**, 95% CI **[-0.056257, 0.152736]**, p=**0.365402**. This is a post-selection development diagnostic, not an unbiased out-of-sample estimate. The full 101-candidate audit is `/tmp/v9-frozen-selection.json`.

The final V9 and V8 model parameter objects were compared and were identical; both used ridge 10 and 2,645 final-fit rows. The exam-phase report records `frozenSelectionVerified=true`.

## Same-holdout final exam

Archive: `/tmp/v8-fresh-epl-2122-2223.json.gz` (2021–22 and 2022–23 EPL).

- **721 eligible fixtures**; 39 skipped for unavailable causal features or decision markets.
- **7,210 causal team observations** checked.
- Prediction range: **2021-09-11 through 2023-05-28**.
- V6 and V8 summaries exactly reproduced the preceding V8 exam, providing a like-for-like comparator check.

| Arm | Points | Exact | Outcome-only | Misses | Correct outcomes | OHR | Exact rate |
|---|---:|---:|---:|---:|---:|---:|---:|
| V6 | 4,620 | 67 | 328 | 326 | 395 | 54.7850% | 9.2926% |
| V8 | **4,830** | **79** | **325** | **317** | **404** | **56.0333%** | **10.9570%** |
| V9 | **4,790** | **72** | **335** | **314** | **407** | **56.4494%** | **9.9861%** |
| V9−V8 | **−40** | **−7** | **+10** | **−3** | **+3** | **+0.4161 pp** | **−0.9709 pp** |
| V9−V6 | **+170** | **+5** | **+7** | **−12** | **+12** | **+1.6644 pp** | **+0.6935 pp** |

Paired uncertainty on the same 721 rows:

| Comparison | Effect | 95% CI | p-value |
|---|---:|---:|---:|
| V9−V8 points/fixture | −0.055479 | [-0.214312, 0.103355] | 0.493096 |
| V9−V6 points/fixture | +0.235784 | [-0.096381, 0.567948] | 0.163867 |
| V9−V8 exact rate | −0.970874 pp | [-2.217541, 0.275794] pp | McNemar 0.189247 |
| V9−V8 outcome rate | +0.416089 pp | [-0.400803, 1.232981] pp | McNemar 0.507813 |
| V9−V6 outcome rate | +1.664355 pp | [-0.371107, 3.699817] pp | McNemar 0.140895 |

V9 therefore did **not** beat V8 on the requested points criterion, and neither the V9−V8 nor V9−V6 paired points intervals establish statistical significance. `overfittingResistanceEstablished=false`, `statisticalSignificanceEstablished=false`, and `champion=false`.

## Reproduction

The two phases are intentionally separate. The first phase must not be given a holdout archive:

```bash
npx tsx scripts/backtest-v9-no-cheat.ts \
  --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
  --selection-out=/tmp/v9-frozen-selection.json \
  --json-out=/tmp/v9-training-report.json
```

The second phase requires the frozen artifact and verifies it against a fresh non-EPL-only recomputation:

```bash
npx tsx scripts/backtest-v9-no-cheat.ts \
  --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
  --frozen-selection=/tmp/v9-frozen-selection.json \
  --holdout-archive=/tmp/v8-fresh-epl-2122-2223.json.gz \
  --json-out=/tmp/v9-report.json
```

To make the champion gate fail closed:

```bash
npx tsx scripts/backtest-v9-no-cheat.ts \
  --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
  --frozen-selection=/tmp/v9-frozen-selection.json \
  --holdout-archive=/tmp/v8-fresh-epl-2122-2223.json.gz \
  --require-improvement
```

Focused checks:

```bash
npx vitest run src/lib/backtest/v9Ensemble.test.ts \
  src/lib/backtest/v9Replay.test.ts \
  src/lib/backtest/v8Ensemble.test.ts \
  src/lib/backtest/v8Replay.test.ts \
  src/lib/backtest/v8Archive.test.ts
npm run typecheck
```

Generated reports and selection artifacts are external to Git:

- `/tmp/v9-training-report.json`
- `/tmp/v9-frozen-selection.json`
- `/tmp/v9-report.json`

Validation: focused V8/V9 tests passed **16/16**, typecheck and focused ESLint passed. The full suite finished with **1,791 passed, 1 failed, 3 skipped**, retaining the known ESPN/httpClient baseline failure; log `/tmp/v9-full-vitest.log`.
