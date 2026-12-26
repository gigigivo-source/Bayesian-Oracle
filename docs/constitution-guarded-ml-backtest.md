# Constitution-Guarded ML Arm — experimental backtest

**Status: DISCARDED (experimental only).** The arm did not pass the predeclared
untouched-holdout significance gate. V6 remains the core/production baseline and
was not modified. This is not approval for production deployment.

## Protocol

- **Archive/population:** `data/historical/phase10/merged-historical-xg.json.gz`,
  EPL (`eng.1`). The replay has 760 archive fixtures and 722 eligible rows with
  all ten team observations and a complete decision-time same-book 1X2 line.
  The 722 IDs and every V6 scoreline were checked against
  `/tmp/global-ep-report.json`: identical IDs, identical predictions, and 4,400
  V6 points in both reports.
- **Forward splits (prediction timestamps, fixed before fitting):**
  - development train: 169 rows before `2020-01-01T00:00:00.000Z`;
  - development validation: 115 rows from that cutoff until
    `2020-07-01T00:00:00.000Z`;
  - untouched holdout: 438 rows from `2020-07-01T00:00:00.000Z` onward.
  Training-match kickoffs precede the relevant evaluation cutoffs, so the
  training labels are available before validation/holdout prediction. Holdout
  rows are used neither to fit the model nor to choose ridge regularization.
- **Features (13):** home/away rolling Understat `team_xG` and `team_xGA`;
  home/away historical `goals_scored`, `goals_conceded`, and
  `corner_average_per_game`; and log de-vigged home/draw/away probabilities from
  the selected 1X2 line. Feature scaling is computed from training rows only.
  Understat snapshots must be strictly before the prediction cutoff. Academy
  historical averages may have the archive's query timestamp exactly at the
  cutoff; their underlying completed-match rows are strictly earlier. Exact
  fixture identity and canonical team subjects are required—no fuzzy club join.
- **Markets:** only complete, same-book, decision-phase `h2h` lines are accepted.
  Closing quotes and Correct Score markets are excluded. The V6 market adapter
  selects the lowest-overround valid line.
- **Model:** two dependency-free, regularized NB2 log-link regressions (home and
  away goals), each with an intercept and 13 ridge-penalized standardized
  coefficients. NB size is fixed at 6, Dixon–Coles rho at `-0.1`, and the score
  grid at 10 goals. Ridge candidates `[1, 10, 100]` were compared using only
  development validation; the final fit uses the 284 development rows. The
  selector retains V6's 50/50 model/market outcome blend and within-outcome
  modal-scoreline rule, replacing only the Poisson/xG component with NB counts.
- **Gate:** on the untouched holdout, require paired points `ML - V6` to have a
  positive mean **and** a paired 95% CI lower bound above zero. A numerical win
  with an interval crossing zero is not retained. No holdout-driven tuning was
  performed after this gate was set.

## Untouched holdout (438 fixtures)

| Arm | Points | Exact | Outcome-only | Misses | Correct outcomes | Exact rate (95% Wilson CI) | OHR (95% Wilson CI) |
|---|---:|---:|---:|---:|---:|---:|---:|
| V6 | 2,610 | 41 | 179 | 218 | 220 | 9.36% [6.98%, 12.45%] | 50.23% [45.56%, 54.89%] |
| Constitution-Guarded ML | 2,760 | 50 | 176 | 212 | 226 | 11.42% [8.77%, 14.74%] | 51.60% [46.92%, 56.24%] |
| **ML − V6** | **+150** | **+9** | **−3** | **−6** | **+6** | **+2.0548 pp** | **+1.3699 pp** |

| Paired comparison (ML − V6) | Difference | 95% CI | Uncertainty test |
|---|---:|---:|---:|
| Points per fixture | +0.342466 | [-0.138209, 0.823141] | paired t p = 0.162136 |
| Exact-score rate | +2.054795 pp | [-1.083920, 5.193509] pp | McNemar p = 0.252870; ML-only/V6-only = 29/20 |
| Correct-outcome rate | +1.369863 pp | [-1.538671, 4.278397] pp | McNemar p = 0.440799; ML-only/V6-only = 24/18 |

The arm was **numerically ahead on points, exact scores, and correct outcomes**,
but none of the paired intervals excludes zero. Therefore the holdout gate
**failed** and the arm is discarded. This is an inconclusive out-of-sample
result, not evidence that V6 should be changed or that the arm is production-ready.

## Development validation (115 fixtures; used for selection only)

| Arm | Points | Exact | Outcome-only | Misses | Correct outcomes | OHR |
|---|---:|---:|---:|---:|---:|---:|
| V6 | 690 | 13 | 43 | 59 | 56 | 48.70% |
| Constitution-Guarded ML | 700 | 14 | 42 | 59 | 56 | 48.70% |

Paired points difference was +0.086957 per fixture (95% CI
[-0.742633, 0.916546], p = 0.835877). Exact-rate difference was +0.869565 pp
(McNemar p = 1.000000); correct-outcome difference was 0 pp (McNemar p =
1.000000). All three ridge candidates had the same validation points mean; the
predeclared tie-break selected the strongest penalty, lambda = 100. The final
fit converged for both regressions.

## Same 722-fixture paired replay (descriptive, not an out-of-sample estimate)

This table includes the same 722 rows as V6 for completeness. The first 169
development-train rows are **in-sample diagnostics**, the 115 validation rows
were used for model selection, and only the 438 later rows are the untouched
holdout. Consequently this aggregate must not be used as evidence of
generalization or to override the holdout gate.

| Arm | Points | Exact | Outcome-only | Misses | Correct outcomes | OHR |
|---|---:|---:|---:|---:|---:|---:|
| V6 | 4,400 | 76 | 288 | 358 | 364 | 50.42% |
| Constitution-Guarded ML | 4,500 | 76 | 298 | 348 | 374 | 51.80% |
| **ML − V6** | **+100** | **0** | **+10** | **−10** | **+10** | **+1.3850 pp** |

Paired points difference was +0.138504 per fixture (95% CI
[-0.228450, 0.505458], p = 0.458924). Exact-rate difference was 0 pp (95% CI
[-2.433809, 2.433809] pp; McNemar p = 1.000000). Correct-outcome difference was
+1.385042 pp (95% CI [-0.856533, 3.626616] pp; McNemar p = 0.274990).

## Reproduction and checks

```bash
npx tsx scripts/backtest-constitution-guarded.ts \
  --json-out=/tmp/constitution-guarded-report.json
npx vitest run \
  src/lib/backtest/constitutionGuardedFeatures.test.ts \
  src/lib/backtest/constitutionGuardedModel.test.ts \
  src/lib/backtest/constitutionGuardedReplay.test.ts
npx tsc --noEmit
```

The full row-level JSON report is `/tmp/constitution-guarded-report.json` (about
5 MB because it retains feature provenance and all scored rows). The focused
tests pass: 3 files / 8 tests. TypeScript and ESLint pass for the new files.
The repository-wide Vitest run has 1,775 passed / 3 skipped / 1 failed; the
same five known baseline files remain red, with no Constitution-Guarded failure.

Exact Market Blend remains blocked by the prior Correct Score audit. Global-EP
remains a separate experimental/read-only arm; neither it nor this discarded ML
arm changes V6.
