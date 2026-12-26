# V5 — xG + Safety Net

## Status

The V5 selector, server xG adapter, separate auto route/UI/persistence namespace, and read-only replay are implemented. **The requested competitive-edge acceptance criterion is not met by the available historical data.** No #1 or statistically significant improvement is claimed.

## Selector contract

- The production adapter reads source-backed pre-kickoff engine xG, preferring `CanonicalMatchStats.home.xg` and `CanonicalMatchStats.away.xg`.
- Those values are the Dixon–Coles Poisson lambda/mu inputs on a normalized grid. Proxy and anchor estimates are not promoted to xG.
- The selected outcome has the highest inclusive H/D/A probability. If the highest exact cell on the whole grid is strictly below 15%, the selector uses the canonical line for that outcome: Home `1-0`, Draw `1-1`, Away `0-1`.
- Otherwise it uses the modal exact cell within the selected outcome. Missing xG fails closed; it never falls back to the legacy rule tree.
- Live resolution is restricted to future `pre` fixtures so post-match/current-match statistics cannot leak into a forecast.

## Replay design

`npm run backtest:v5` is read-only. OpenFootball supplies the 760-fixture EPL spine and matchweek grouping for 2019–20 and 2020–21. The pinned Phase 10 archive supplies Understat rolling `team_xG` observations. Joins require translated team names and matching final scores; ambiguous joins or score mismatches abort the replay.

An archived xG row is eligible only when it is a goals-valued `rolling_average`, has at least three prior samples, belongs to the canonical fixture/team identity, and has a provenance timestamp strictly before both the prediction cutoff and kickoff. The legacy rule tree is retained with its legacy τ adapter and round-level snipe budget. Both arms are scored on the same eligible fixtures.

**Limitation:** these archived values are rolling prior-match Understat averages, not an independent snapshot of the live engine's canonical pre-kickoff `home.xg`/`away.xg`. This is an exploratory proxy replay, not acceptance evidence for the live engine-xG model. There is also no independent holdout in this report.

## Overall result

Scoring is exact = 20, outcome-only = 10, miss = 0. Outcome Hit Rate includes both exact and outcome-only correct outcomes.

| Arm | Total Points | Exact Hits | Outcome-only Hits | Misses | Correct Outcomes | Outcome Hit Rate | Skipped |
|---|---:|---:|---:|---:|---:|---:|---:|
| Legacy rule tree | 3,890 | 75 | 239 | 408 | 314 | 43.49% | 38 |
| V5 xG + Safety Net | 3,950 | 64 | 267 | 391 | 331 | 45.84% | 38 |

- Fixtures represented: 760; paired eligible fixtures: 722; skipped for unavailable pre-match xG: 38.
- Safety Net applied on 613 of 722 eligible fixtures.
- Paired points difference (V5 − legacy): **+0.0831 points/fixture**, 95% Student-t CI **[-0.5068, 0.6730]**, **p = 0.7822**.
- Paired Outcome Hit Rate difference: **+2.3546 percentage points**; discordant legacy-only/V5-only outcomes **110/127**; exact McNemar **p = 0.298647**.

Both tests fail to find a statistically significant improvement. The +60 raw point difference is therefore not evidence of a competitive edge.

## By season

| Season | Eligible / skipped | Legacy points | V5 points | Legacy OHR | V5 OHR | Paired points 95% CI | Paired p |
|---|---:|---:|---:|---:|---:|---:|---:|
| 2019–20 | 284 / 30 | 1,520 | 1,600 | 42.61% | 46.48% | [-0.6898, 1.2532] | 0.5686 |
| 2020–21 | 438 / 8 | 2,370 | 2,350 | 44.06% | 45.43% | [-0.7893, 0.6979] | 0.9040 |

## Reproduce

```bash
npm run backtest:v5
npm run backtest:v5 -- --detail
npm run backtest:v5 -- --require-significant-improvement
npm run backtest:v4
```

The explicit V5 acceptance-gate command currently exits 1 because the paired improvement is not significant. The V4 regression replay remains 11,340 legacy versus 11,360 global-EV points over 1,900 fixtures.

## Verification

- `tsc --noEmit`: passed.
- `eslint src --quiet`: passed.
- Focused V5 selector, adapter, archive, replay, API, and existing V4 regression tests: passed.
- Full `vitest run`: exits 1 with the repository's baseline failure set: four suite-load failures (`openfootball.test.ts`, `settle.grace.test.ts`, `settle.test.ts`, and `watchdog.test.ts` from incomplete `httpClient` mocks) plus the ESPN latency-breaker test. A read-only archive of `HEAD` confirms the baseline has the same five failed files and one failed test, with **1718 passed, 1 failed, 3 skipped**. The V5 checkpoint had **1738 passed** with the same failure identities. It is not a clean pass.

To establish the requested live-engine acceptance result, the next required input is a point-in-time canonical engine xG snapshot (or a reproducible provider/archive of `home.xg`/`away.xg`) plus an independent holdout. Rolling Understat averages must not be relabelled as that snapshot.
