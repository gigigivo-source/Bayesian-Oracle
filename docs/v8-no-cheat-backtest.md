# V8 — No-Cheat Protocol

## Status

**Research protocol status: experimental; the backtest itself does not modify V6. The fresh later-EPL exam has been run, but V8 is not champion-qualified under the frozen gate.** The exam produced a numerical gain with uncertainty that includes zero; it is not evidence of overfitting resistance or statistically significant improvement. The separate production deployment decision and app integration are documented in `v8-production-integration.md`; they do not change this research gate.

Exact Market Blend remains blocked. This work does not modify the existing V4–V7 implementations. The earlier Constitution-Guarded ML arm remains discarded on its old EPL exam; V8 is a separate experimental ensemble and does not reuse that old holdout or promote the old arm.

## Frozen architecture

V8 is a 50/50 ensemble of the existing V6 hybrid selector and the regularized negative-binomial (NB2) goal-count model. The protocol is recorded in `src/lib/backtest/v8Protocol.ts` before the fresh exam was scored.

The two probability objects are deliberately separate:

1. **Outcome lock:** average V6's blended 1X2 distribution and the NB model's blended 1X2 distribution, then select H/D/A.
2. **Exact score:** average the normalized V6 Poisson/xG scoreline grid and the NB model scoreline grid, then select the modal cell inside the locked outcome.

There is no Correct Score market in V8. No joint Correct Score distribution is inferred from 1X2 odds. The market affects the outcome lock through the component selectors; it is not presented as an exact-score market.

The NB component uses two ridge-regularized NB2 log-link regressions, a training-only feature scaler, Dixon–Coles low-score correction, and the existing causal point-in-time feature extractor. Ridge candidates are frozen at **1, 10, 100**. Selection uses the maximum inner-validation paired points mean (V8 minus V6), with the stronger ridge winning an exact tie. The final fit uses the selected ridge on all eligible non-EPL rows in the frozen development window.

## Training data isolation and chronology

The training source is `data/historical/phase10/merged-historical-xg.json.gz`.

- The archive contains 3,551 raw fixtures: 760 EPL and 2,791 non-EPL.
- The training view removes all 760 EPL fixtures and their odds/results before canonical ingestion.
- 2,645 non-EPL fixtures are eligible; 146 are skipped because causal features or a decision market are unavailable.
- Inner train: **572 fixtures** with prediction time before **2020-01-01T00:00:00.000Z**.
- Inner validation: **2,073 fixtures** from that cutoff until **2021-06-01T00:00:00.000Z**.
- Final non-EPL fit: **2,645 fixtures**.
- The causal audit checked **26,450 team observations** and **2,645 decision markets**.

The CLI rejects overlapping fixture IDs, non-forward inner splits, and a holdout that is not later than every training row. It uses a frozen three-hour result-completion buffer when checking that training labels precede the next cutoff. The archive does not carry an independent result-availability timestamp, so that buffer is an explicit archive assumption; external provenance must still be verified before a real final exam.

The existing 722 eligible EPL fixtures are **not** used for V8 training, tuning, or as an untouched final exam.

## Fresh later-EPL archive

A fresh archive was constructed outside Git from pinned public GitHub sources:

- **Understat shots:** `PhilipVickery/445FinalProject`, commit `32231406d25d42e18a0325e348f859b28d08abd0`, file `epl_shots_2016_2025.csv`, collected with `soccerdata`'s Python Understat reader. The full file contains shot-level Understat game/team/player IDs.
- **Results and decision odds:** `Char2mant/futbol-veri-aynasi`, commit `f163b2d94d5af620fecbfc44b1563fe43919a6e1`, files `data/fd/2122/E0.csv` and `data/fd/2223/E0.csv`.
- The identity join uses shared Understat game/player IDs with the pinned legacy Understat archives, followed by a complete fixture and reconstructed-score check. **No FotMob xG values are used.**

`scripts/prepare-v8-understat.py` requires every target game to have two known teams, a unique football-data fixture, and a matching reconstructed score. Its audit passed **760/760 games and 760/760 fixtures with zero failures**, covering 19,419 shot rows. The audit is `/tmp/v8-understat-audit.json`.

The resulting archive is `/tmp/v8-fresh-epl-2122-2223.json.gz`; its provenance manifest is `/tmp/v8-fresh-epl-2122-2223-manifest.json`.

- Raw archive: **760 EPL fixtures and results**, covering 2021–22 and 2022–23, with **48,623 odds quotes**.
- Eligible final-exam rows: **721**; 39 rows were skipped for unavailable causal features or decision markets.
- Eligible prediction range: **2021-09-11 through 2023-05-28**.
- Causal audit: **7,210 team observations** and **721 decision markets**.
- Features use only prior completed matches in the two-season EPL partition, with the existing three-hour completion buffer. The current fixture and future matches are excluded by the canonical cutoff logic.

The pinned source commit contains `epl_shots_2016_2025.csv` as blob `79b25a15da118b8633ffe16f3d0fdd8906ed50a2`, matching the local file. It has no `LICENSE` file, and GitHub's license endpoint returned 404; attribution is retained and no open-license claim is made. The archive's chronology and disjointness from training were checked by the CLI. GitHub content and source hashes do not independently prove publisher authenticity; that external provenance caveat remains explicit.

## Non-EPL development results

These are development diagnostics, not the final exam. Validation was used to select ridge, and the final refit includes validation rows; the intervals therefore do not provide an unbiased out-of-sample estimate.

| Ridge | V6 points / OHR | V8 points / OHR | Paired V8−V6 mean | 95% CI | p-value |
|---:|---:|---:|---:|---:|---:|
| 1 | 12,780 / 52.05% | 13,300 / 53.50% | +0.250844 | [0.090624, 0.411065] | 0.0021658 |
| **10 (selected)** | **12,780 / 52.05%** | **13,310 / 53.40%** | **+0.255668** | **[0.096865, 0.414471]** | **0.0016151** |
| 100 | 12,780 / 52.05% | 13,280 / 53.30% | +0.241196 | [0.083199, 0.399193] | 0.0027878 |

After the final refit, the inner-validation diagnostic is V6 **12,780 / 52.05% OHR** versus V8 **13,310 / 53.30% OHR**, with paired mean **+0.255668**, 95% CI **[0.100862, 0.410474]**, and p=**0.0012191**. This is post-selection and in-sample for the final fit; it is not a champion result.

## Fresh EPL final exam

V6 and V8 were scored on the identical **721** fresh rows after the final non-EPL fit and ridge selection.

| Arm | Points | Exact | Outcome-only | Misses | Correct outcomes | OHR | Exact rate |
|---|---:|---:|---:|---:|---:|---:|---:|
| V6 | 4,620 | 67 | 328 | 326 | 395 | 54.7850% | 9.2926% |
| **V8** | **4,830** | **79** | **325** | **317** | **404** | **56.0333%** | **10.9570%** |
| V8−V6 | **+210** | **+12** | **−3** | **−9** | **+9** | **+1.2483 pp** | **+1.6644 pp** |

Paired uncertainty:

- **Points:** mean **+0.291262**, 95% CI **[-0.007714, 0.590239]**, p=**0.0561949**; the interval includes zero.
- **Exact-score rate:** **+1.664355 pp**, 95% CI **[-0.219555, 3.548265]**, McNemar p=**0.111403**.
- **Outcome rate:** **+1.248266 pp**, 95% CI **[-0.617573, 3.114105]**, McNemar p=**0.242960**.

The historical V6 reference remains **4,400 points and 50.42% OHR on 722 fixtures**. V8's fresh-exam total and OHR exceed those numerical reference values, and V8 beats V6 on the same fresh rows, but the frozen champion gate also requires a like-for-like 722-row comparison. This exam has **721** eligible rows, so that condition is false. The gate therefore remains **failed / champion=false**.

| Gate component | Result |
|---|---|
| V8 points > 4,400 | Pass (4,830) |
| V8 OHR > 50.42% | Pass (56.0333%) |
| Positive paired V8−V6 improvement | Pass (+0.291262 mean) |
| Like-for-like 722-row exam | **Fail (721 rows)** |
| Overall champion gate | **Fail** |

`overfittingResistanceEstablished=false` and `statisticalSignificanceEstablished=false`. The numerical gain is retained as an experimental observation, not promoted to a production claim.

## Diagnostic fixture ledger

Use the standalone ledger command to inspect eligibility without fitting a model,
selecting ridge parameters, scoring predictions, or changing the production
artifact:

```bash
npx tsx scripts/v8-fixture-ledger.ts \
  --holdout-archive=/tmp/v8-fresh-epl-2122-2223.json.gz \
  --json-out=/tmp/v8-fixture-ledger.json
```

The JSON contains every fixture in the filtered holdout cohort in exam order,
eligible/skipped status, skip reason, diagnostic issue codes, observation and
decision-quote counts, selected bookmaker, and observation audits for eligible
rows. `modelFitted` and
`predictionsScored` are explicitly `false`. The command uses the same
`prepareV8Rows()` eligibility path as the exam; it does not relax any causal,
market, or feature requirement.

For a same-cohort comparison, optionally supply a reference archive:

```bash
npx tsx scripts/v8-fixture-ledger.ts \
  --holdout-archive=/tmp/v8-fresh-epl-2122-2223.json.gz \
  --reference-archive=/path/to/same-cohort-reference.json.gz \
  --json-out=/tmp/v8-fixture-ledger-with-reference.json
```

The reference section includes raw-cohort and eligible/skipped set differences,
including `referenceEligibleButHoldoutSkippedFixtureIds`. A different season or
fixture population makes `sameRawFixturePopulation` false; its set differences
are cohort differences, not evidence of one missing row. Generated ledgers stay
outside Git.

## Reproduction

The source CSVs used for the fresh archive are external `/tmp` artifacts. With those pinned files present:

```bash
python scripts/prepare-v8-understat.py \
  --full-shots=/tmp/v8-fresh-sources/philip-epl-shots.csv \
  --legacy-shots=/tmp/v8-fresh-sources/shots_epl_19-20.csv \
  --legacy-shots=/tmp/v8-fresh-sources/shots_epl_20-21.csv \
  --legacy-shots=/tmp/v8-fresh-sources/shots_epl_21-22.csv \
  --football=2122:/tmp/v8-fresh-sources/E0-2122.csv \
  --football=2223:/tmp/v8-fresh-sources/E0-2223.csv \
  --out=/tmp/v8-understat-joined.csv \
  --audit-out=/tmp/v8-understat-audit.json

npx tsx scripts/build-v8-fresh-epl-archive.ts \
  --football=2122:/tmp/v8-fresh-sources/E0-2122.csv \
  --football=2223:/tmp/v8-fresh-sources/E0-2223.csv \
  --joined-xg=/tmp/v8-understat-joined.csv \
  --audit=/tmp/v8-understat-audit.json \
  --out=/tmp/v8-fresh-epl-2122-2223.json.gz \
  --manifest-out=/tmp/v8-fresh-epl-2122-2223-manifest.json

npx tsx scripts/backtest-v8-no-cheat.ts \
  --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
  --holdout-archive=/tmp/v8-fresh-epl-2122-2223.json.gz \
  --json-out=/tmp/v8-no-cheat-report.json
```

To make the acceptance gate fail closed when no champion-qualified exam exists:

```bash
npx tsx scripts/backtest-v8-no-cheat.ts --require-improvement
```

Focused checks:

```bash
npx vitest run src/lib/backtest/v8Ensemble.test.ts \
  src/lib/backtest/v8Archive.test.ts src/lib/backtest/v8Replay.test.ts \
  src/lib/backtest/constitutionGuardedFeatures.test.ts src/lib/backtest/v5Archive.test.ts
npm run typecheck
```

The generated machine-readable report is `/tmp/v8-no-cheat-report.json`; generated archives, source CSVs, and audit files are intentionally kept outside Git.
