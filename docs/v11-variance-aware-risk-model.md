# V11 — Variance-Aware Risk Model

## Status

**Experimental same-holdout diagnostic only; not a fresh or independent exam.**
The frozen selection produced `tau=1` and `dynamicApproved=false`, so V11 used the
V8 fallback on every diagnostic row. No threshold was retuned after seeing the
diagnostic. V6, V8, V9, and V10 were not modified.

This fallback result is **not** evidence that all dynamic weighting or all
variance-aware policies fail. It is the result of this frozen V11 selection run.

A report-only correction normalized the legacy V8 row-split label to
`same_holdout_diagnostic`; it did not change the frozen model, threshold,
protocol, artifact hash, predictions, or scores.

## Frozen protocol

- TV disagreement is `0.5 * sum_H,D,A(abs(normalized V6 probability - normalized
  ML probability))`. Low variance is `V <= tau`; high variance is strictly
  `V > tau`.
- The safety outcome is `argmax_o min(V6_o, ML_o)`, with deterministic H/D/A
  order for an exact tie. The exact scoreline is the modal cell of the normalized
  50/50 V6/NB ensemble grid within that safe outcome; exact-score selection is
  not a separate elimination of exact-score risk.
- The complete pre-registered grid is 21 thresholds: `0, 0.05, ..., 1.00`.
  `tau=1` is an explicit V8 fallback, not a safety branch.
- Non-EPL chronological folds are 572 inner-training rows before 2020-01-01,
  1,205 threshold-selection rows during 2020, and 868 one-time assessment rows
  from 2021-01-01 through 2021-05-31. Selection uses rolling causal base fits;
  the assessment fold is diagnostic and cannot select, reject, or retune tau.
- Selection requires valid predictions, strictly more realized points than V8,
  and exact-hit-rate non-inferiority within 0 pp. Qualifying thresholds are
  ranked by points, then higher OHR, then fewer safety switches, with a frozen
  deterministic higher-threshold final tie-break. If none qualifies, tau=1 is
  frozen.
- After selection and the one-time non-EPL assessment, the NB base model is
  refit on all 2,645 eligible non-EPL rows. The complete pipeline, protocol,
  branch rules, tie-breakers, and training data hash are frozen before the V11
  holdout read.
- V6, V8, and V11 are scored on identical rows with 20 exact / 10 outcome-only /
  0 miss. A same-holdout champion claim requires V11 to beat V8 in points and
  OHR, exact-hit non-inferiority, a paired V11-V8 points 95% CI excluding zero in
  V11's favor, and mean paired V11-V8 improvement of at least 0.50 points/fixture
  with its 95% CI excluding zero. Otherwise `champion=false`.

## Reproduction commands

Training-only phase (the holdout is not an argument and is not opened):

```bash
npx tsx scripts/backtest-v11-no-cheat.ts \
  --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
  --pipeline-out=/tmp/v11-frozen-pipeline.json \
  --json-out=/tmp/v11-training-report.json
```

Same-holdout diagnostic phase (the CLI verifies and deterministically recomputes
the non-EPL artifact before opening the holdout):

```bash
npx tsx scripts/backtest-v11-no-cheat.ts \
  --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
  --frozen-pipeline=/tmp/v11-frozen-pipeline.json \
  --holdout-archive=/tmp/v8-fresh-epl-2122-2223.json.gz \
  --exam-type=same-holdout \
  --json-out=/tmp/v11-report.json
```

## Selection and freeze audit

- Training archive SHA-256:
  `b9e918880b839293b866ac414114b499d279d972b33e95bd3f69755274dad218`.
- Fold counts: **572 / 1,205 / 868**; final fit: **2,645** rows.
- Causal observations checked: **26,450**; opposite-league fixtures excluded
  from training: **760**; EPL rows in the training view: **0**.
- No selection-fold threshold strictly beat V8. The selection-fold V8 total was
  **7,690** points; the best V11 total was also **7,690**, so strict improvement
  eligibility failed. The later non-EPL assessment was V8/V11 **5,640** points.
- Frozen selection: `tau=1`, `dynamicApproved=false`,
  `fallbackReason=no_selection_fold_threshold_qualified`.
- Frozen pipeline file SHA-256:
  `5e83fb2efe434a6472ca9771a379ff6d14a95a5f84547bad40d92e592e9e4953`.
- Frozen pipeline payload hash:
  `f5667894f49e45cdf10e9eb54973c633710f27e0e8783a1bcccbb6cd9cba65eb`.
- Frozen protocol hash:
  `8df2425fbf4366d9c81ea0583e206bf8a0515e3484143728c6c74d7137fe2b88`.
- Training report SHA-256:
  `2d0cdb91542bf84907693f08af3f92a60adb97d03be02291b6c66e139d6b528f`.

## Same-holdout diagnostic — 721 identical eligible rows

The archive is the already-used 2021–22/2022–23 archive, SHA-256
`5449755ce9e35775e216adef2c7fa9d8d7e3c9439b60aa83b803b9eb7c1cae05`.
It has 721 eligible rows and 39 skipped rows for unavailable pre-match features
or decision markets. It is not labelled fresh or independent.

| Arm | Points | Exact | Outcome-only | Misses | Correct outcomes | OHR |
|---|---:|---:|---:|---:|---:|---:|
| V6 | 4,620 | 67 | 328 | 326 | 395 | 54.7850% |
| V8 | 4,830 | 79 | 325 | 317 | 404 | 56.0333% |
| V11 | 4,830 | 79 | 325 | 317 | 404 | 56.0333% |

- V11 used fallback on **721/721** rows; safety switches: **0**; pick changes
  from V8: **0**.
- Paired V11−V8 points: mean **0.0000**, 95% CI **[0.0000, 0.0000]**, p=**1**.
- Paired V11−V6 points: mean **+0.291262**, 95% CI
  **[−0.007714, 0.590239]**, p=**0.0561949**; this interval does not exclude
  zero in V11's favor.
- Exact-hit non-inferiority versus V8 is true (difference **0 pp**), but the
  points, OHR, significance, and 0.50-point massive-margin requirements fail.
  Therefore **`champion=false`** and the result remains diagnostic only.
- V11 report SHA-256:
  `83e5d7c511c8e21958d0a56730db555dd43cfe7e80453494dc2650b1896c7e1c`.
  Every serialized row uses `split=same_holdout_diagnostic`; the report contains
  no `fresh_epl_holdout` label.

## Verification

- `npm run typecheck -- --pretty false`: passed.
- `npm run lint` (`eslint .`): passed (`/tmp/v11-final-eslint.log`).
- Focused V8–V11 Vitest: **7 files / 22 tests passed** (`/tmp/v11-final-focused-vitest.log`).
- V11 focused tests: **5 tests passed**, including strict threshold boundaries,
  consensus ties, causal replay, fallback, assessment isolation, and artifact
  tamper detection.
- Full `npm test`: **1,802 passed / 1 failed / 3 skipped**; five unrelated
  suites fail on the pre-existing ESPN/httpClient mock issue
  (`ESPN_REQUEST_TIMEOUT_MS`) and the ESPN latency-breaker assertion. The V11
  test file passes in the full run. Log: `/tmp/v11-final-vitest.log`.
- Internal V6/V8 replay verification: `byteIdentical=true`, including all 721
  comparator rows.
- Independent audit against `/tmp/v8-no-cheat-report.json`: after normalizing
  only the legacy V8 archive label to `same_holdout_diagnostic`, all common V6/V8
  row fields are identical; the canonical baseline payload SHA-256 in both
  normalized reports is
  `dbd17fdf83d0859eabe89452a4b43dc9dd6137b5718db41824685e92de89e433`.

A new independent V11 claim would require a later EPL archive with complete
causal coverage and no prior V11 threshold tuning. The 2021–22/2022–23 archive
cannot be relabelled as that exam.
