# V7 — Draw Rescue

## Status

V7 is implemented as an isolated experimental selector and read-only replay arm. **V6, V5, and Legacy predictions are unchanged.** V7 does **not** meet the requested acceptance targets: on the same 722 eligible fixtures it reaches **50.69% Outcome Hit Rate** and **356 misses**, versus the requested **above 60%** and **below 300**. It is not promoted to a production route or persistence namespace while those gates fail.

The archived xG values remain rolling Understat prior-match `team_xG` observations, explicitly a proxy rather than a verified live canonical-engine snapshot. The replay also informed the design of this experimental rule; its p-values are descriptive proxy-replay inference, not independent out-of-sample validation.

## Selector contract

V6 first computes its existing 50/50 blend of the inclusive Dixon–Coles/Poisson outcome distribution and the de-vigged same-book market distribution.

V7 then applies this bounded rule:

```text
xgGap = abs(homeXg - awayXg)
if xgGap < 0.3:
    blended.D += 0.10 probability points
    renormalize blended H/D/A
    select the outcome using the declared H/D/A tie order
if the boost newly changes V6 H/A to D:
    exact scoreline = 1-1 (Safety Net Draw)
else:
    retain the V6 exact scoreline
```

The threshold is strict: a gap of exactly `0.3` is outside the rescue window. The boost is applied to the final blended distribution, but `1-1` is used only for a **newly rescued** Draw. An existing V6 Draw and every non-tight fixture retain their V6 scoreline. Missing or invalid xG/market inputs fail closed.

This is deliberately not a hard “every tight match is a draw” rule. A hard `1-1` override for every gap below `0.3` was rejected after replay: it recovered 78 draws but lost 99 previously correct V6 Home/Away outcomes, producing **47.51% OHR and 379 misses**. The bounded boost is an explicit experimental hyperparameter, not a validated canonical parameter.

## Overall result

Scoring is exact = 20, outcome-only = 10, miss = 0. Outcome Hit Rate includes exact and outcome-only correct outcomes. All arms use the same 722 fixtures.

| Arm | Total Points | Exact Hits | Outcome-only Hits | Misses | Correct Outcomes | Outcome Hit Rate |
|---|---:|---:|---:|---:|---:|---:|
| Legacy rule tree | 3,890 | 75 | 239 | 408 | 314 | 43.49% |
| V5 xG + Safety Net | 3,950 | 64 | 267 | 391 | 331 | 45.84% |
| V6 Hybrid Market | 4,400 | 76 | 288 | 358 | 364 | 50.42% |
| **V7 Draw Rescue** | **4,460** | **80** | **286** | **356** | **366** | **50.69%** |

Fixtures represented: 760; paired eligible: 722; skipped: 38. V5 Safety Net applied on 613/722. V7 gains **60 points** over V6 and **570 points** over Legacy.

### Paired points inference

Differences are the named first arm minus the comparator.

| Comparison | Mean points/fixture | 95% Student-t CI | p | Significant improvement? |
|---|---:|---|---:|---|
| V6 − Legacy | +0.7064 | [0.1347, 1.2781] | 0.015519 | Yes, in this proxy |
| V6 − V5 | +0.6233 | [0.2421, 1.0044] | 0.001384 | Yes, in this proxy |
| **V7 − Legacy** | **+0.7895** | **[0.2055, 1.3734]** | **0.008121** | **Yes, in this proxy** |
| **V7 − V6** | **+0.0831** | **[-0.1889, 0.3551]** | **0.548872** | **No** |
| V7 − V5 | +0.7064 | [0.2732, 1.1395] | 0.001427 | Yes, in this proxy |

The important comparison is V7 against V6: the +60-point total gain is not statistically significant in this replay.

### Paired Outcome Hit Rate inference

| Comparison | OHR difference | Discordant first-only/second-only | Exact McNemar p |
|---|---:|---:|---:|
| V7 − Legacy | +7.2022 pp | 88/140 | 0.000697 |
| **V7 − V6** | **+0.2770 pp** | **22/24** | **0.882996** |
| V7 − V5 | +4.8476 pp | 32/67 | 0.000562 |

For V7 − V6, the discordant counts are V6-only correct = 22 and V7-only correct = 24. The two-outcome gain is therefore not a significant paired outcome improvement.

## By season

| Season | Eligible / skipped | Legacy points / OHR | V5 points / OHR | V6 points / OHR | V7 points / OHR |
|---|---:|---:|---:|---:|---:|
| 2019–20 | 284 / 30 | 1,520 / 42.61% | 1,600 / 46.48% | 1,790 / 50.70% | 1,820 / 51.76% |
| 2020–21 | 438 / 8 | 2,370 / 44.06% | 2,350 / 45.43% | 2,610 / 50.23% | 2,640 / 50.00% |

V7 gains 30 points over V6 in each season, but its OHR change is +1.06 pp in 2019–20 and −0.23 pp in 2020–21. Neither seasonal V7-versus-V6 points comparison is significant (p=0.612950 and p=0.710270 respectively).

## Draw Rescue autopsy

V7 has **356 wrong-outcome misses**, **286 correct-outcome/wrong-exact-score results**, and **80 exact hits**. Relative to V6 it is better on 24 fixtures, worse on 22, and unchanged on 676 (**+60 points**). Relative to Legacy it is better on 164, worse on 112, and unchanged on 446 (**+570 points**).

The rescue was activated on **244** tight-xG fixtures. It changed the outcome on **63** fixtures; **24** of those rescues were correct and all 24 were actual Draws. Across the full replay, V7 gained 24 V6 outcomes and lost 22.

| Rescue metric | Count |
|---|---:|
| Tight-xG boost activated | 244 |
| V6 H/A outcome changed to Draw | 63 |
| Correct rescued outcomes | 24 |
| Actual Draws rescued | 24 |
| V6 outcomes gained by V7 | 24 |
| V6 outcomes lost by V7 | 22 |

### Predicted versus actual outcome — V7

Rows are V7 predicted H/D/A; columns are actual H/D/A. Counts include all 722 scored fixtures.

| V7 prediction \ Actual | Home | Draw | Away | Row total |
|---|---:|---:|---:|---:|
| Home | 199 | 74 | 88 | 361 |
| Draw | 20 | 24 | 22 | 66 |
| Away | 84 | 68 | 143 | 295 |

V7 still misses **142 of the 166 actual Draws**. It recovers 24, not all 166.

### Correct outcomes by actual result

| Actual outcome | Fixtures | Legacy correct | V5 correct | V6 correct | V7 correct |
|---|---:|---:|---:|---:|---:|
| Home | 303 | 176 | 177 | 212 | 199 |
| Draw | 166 | 30 | 1 | 0 | 24 |
| Away | 253 | 108 | 153 | 152 | 143 |

The Home/Away trade-off is explicit: V7 loses 13 correct Home outcomes and 9 correct Away outcomes while gaining 24 Draw outcomes. Thus the draw blind spot is reduced, but the Home/Away success is not preserved exactly.

### Fixture examples

These examples come from the generated V7 report; `--detail` prints every scored fixture.

| Fixture | Actual | xG gap | V6 | V7 | Autopsy |
|---|---|---:|---|---|---|
| West Ham v Sheffield United | 1–1 | 0.1570 | 1–0 (0 pts) | 1–1 (20 pts) | Correct exact Draw rescue |
| Arsenal v Spurs | 2–2 | 0.2106 | 0–1 (0 pts) | 1–1 (10 pts) | Correct Draw outcome, wrong exact score |
| Sheffield United v Southampton | 0–1 | 0.1315 | 2–1 (0 pts) | 1–1 (0 pts) | Rescue still wrong; actual Away win |
| Bournemouth v Everton | 3–1 | 0.2978 | 2–1 (10 pts) | 1–1 (0 pts) | V6 Home outcome lost to the rescue |

## Reproduce

```bash
npm run backtest:v7
npm run backtest:v7 -- --detail
npm run backtest:v7 -- --json-out=/tmp/v7-report.json
npm run backtest:v7 -- --require-significant-improvement
npm run backtest:v7 -- --require-targets
npm run backtest:v6
```

`--require-targets` exits 1 for this report because OHR is not above 60% and misses are not below 300. `--require-significant-improvement` also exits 1 because V7 does not significantly improve over both Legacy and V6. The JSON report contains all scored rows, paired comparisons, market provenance, outcome matrices, rescue diagnostics, and bounded autopsy examples. The replay is read-only and does not fetch or write production forecasts.

## Verification

- `npm run typecheck` (`tsc --noEmit`): passed.
- `npx eslint src --quiet`: passed.
- Focused V7 selector/replay and V6 regression tests: **8 tests passed** across 3 files.
- `git diff --check`: passed.
- V6 report regenerated after V7: **byte-identical** to the pre-V7 report.
- Full current `vitest run`: **1,761 passed, 1 failed, 3 skipped**; 171 passed files, 5 failed files, 1 skipped file.
- Read-only `git archive HEAD` baseline: **1,718 passed, 1 failed, 3 skipped**; 159 passed files, 5 failed files, 1 skipped file.
- The baseline and current sorted failure-identity lines are **byte-identical after ANSI normalization** (SHA-256 `7c574c7004e74c05b93c5836fad04ccfbfbda523bd7abc34ce57d334659d4695`), with no additions or removals: four incomplete-HTTP-mock suite-load failures and the existing ESPN latency-breaker test. The full suite still exits 1 for those pre-existing failures; this is a no-new-failure gate, not a clean-suite claim.
- `npm run backtest:v7 -- --require-targets`: exits 1 as expected (`OHR=50.69%`, `misses=356`).
- `npm run backtest:v7 -- --require-significant-improvement`: exits 1 as expected because the V7-versus-V6 paired improvement is not significant.
