# V6 — Hybrid Market

## Status

The V6 selector, canonical-first server adapter, timestamped live-market adapter, separate auto route/UI/persistence namespace, and read-only three-arm replay are implemented. **The requested measured targets are not met by the available historical proxy:** V6 reaches **50.42% Outcome Hit Rate** and **358 misses**, versus the requested **above 60%** and **below 300**. The significant paired improvements below are proxy-replay results, not evidence of a live canonical-engine competitive edge.

## Selector contract

For each fixture, V6 uses one complete same-book decimal 1X2 line. If `q` is the normalized Dixon–Coles/Poisson inclusive H/D/A distribution and `m` is the de-vigged bookmaker distribution:

```text
m_o = (1 / odds_o) / (1 / home + 1 / draw + 1 / away)
blended_o = 0.5 * q_o + 0.5 * m_o       for o in {H, D, A}
outcome* = argmax blended_o             (exact ties use H, D, A order)
score* = argmax q(cell) within outcome*
```

The blended distribution locks only the 1X2 outcome. The exact scoreline is then the modal xG-grid cell inside that locked outcome; bookmaker odds do not choose the exact score. There is no Legacy tier or V5 Safety Net fallback. Missing/invalid xG or market input fails closed.

The archive adapter accepts only complete named-book lines with valid decimal odds, an overround in `(1, 1.30]`, exact fixture identity, decision phase, and a common observation timestamp/basis. It chooses the complete line with the lowest overround, retaining source order for an exact tie. Null-bookmaker average/maximum rows are not promoted to bookmaker quotes.

## Point-in-time controls

- The OpenFootball spine supplies 760 EPL fixtures for 2019–20 and 2020–21. Archive joins require translated team names and matching final scores; ambiguous joins and score mismatches abort.
- Odds are then joined by the **exact archived fixture ID**. No fuzzy club matching is used for odds.
- Only `decision` h2h quotes at or before `prediction_at` and strictly before kickoff are eligible. Closing quotes and later observations are excluded. `inferred-decision-cutoff` remains explicitly inferred; it is not presented as source-reported.
- The 722 paired-eligible fixtures all have a complete decision market. The other 38 fixtures are skipped for `pre_match_xg_unavailable`; no odds are invented for them.
- Archived xG remains **rolling Understat prior-match team_xG**, explicitly a proxy. It is not a verified live canonical engine snapshot and is not acceptance evidence for production xG.
- Production V6 uses the canonical-first future-pre-kickoff xG adapter. Its live market adapter bypasses the undated persistent odds cache, records the client receipt time of a fresh provider response as `client-observed-response`, and rejects fixtures already started by that time. Bzzoiro/ESPN consensus is not substituted for bookmaker odds.

## Overall result

Scoring is exact = 20, outcome-only = 10, miss = 0. Outcome Hit Rate includes exact and outcome-only correct outcomes. All arms use the same 722 fixtures.

| Arm | Total Points | Exact Hits | Outcome-only Hits | Misses | Correct Outcomes | Outcome Hit Rate |
|---|---:|---:|---:|---:|---:|---:|
| Legacy rule tree | 3,890 | 75 | 239 | 408 | 314 | 43.49% |
| V5 xG + Safety Net | 3,950 | 64 | 267 | 391 | 331 | 45.84% |
| **V6 Hybrid Market** | **4,400** | **76** | **288** | **358** | **364** | **50.42%** |

Fixtures represented: 760; paired eligible: 722; skipped: 38. V5 Safety Net applied on 613/722.

### Paired points inference

Differences are the named first arm minus the comparator.

| Comparison | Mean points/fixture | 95% Student-t CI | p | Significant improvement? |
|---|---:|---|---:|---|
| V5 − Legacy | +0.0831 | [-0.5068, 0.6730] | 0.7822 | No |
| V6 − Legacy | +0.7064 | [0.1347, 1.2781] | 0.0155 | Yes, in this proxy |
| V6 − V5 | +0.6233 | [0.2421, 1.0044] | 0.001384 | Yes, in this proxy |

### Paired Outcome Hit Rate inference

| Comparison | Difference | Discordant first-only/second-only | Exact McNemar p |
|---|---:|---:|---:|
| V5 − Legacy | +2.3546 pp | 110/127 | 0.298647 |
| V6 − Legacy | +6.9252 pp | 85/135 | 0.000912 |
| V6 − V5 | +4.5706 pp | 21/54 | 0.000176 |

## By season

| Season | Eligible / skipped | Legacy points / OHR | V5 points / OHR | V6 points / OHR |
|---|---:|---:|---:|---:|
| 2019–20 | 284 / 30 | 1,520 / 42.61% | 1,600 / 46.48% | 1,790 / 50.70% |
| 2020–21 | 438 / 8 | 2,370 / 44.06% | 2,350 / 45.43% | 2,610 / 50.23% |

## Mistake autopsy

V6 has **358 wrong-outcome misses**, **288 correct-outcome/wrong-exact-score results**, and **76 exact hits**. Relative to V5, it is better on 86 fixtures, worse on 50, and unchanged on 586 (**+450 total points**). Relative to Legacy, it is better on 159, worse on 109, and unchanged on 454 (**+510 total points**).

The xG and market favorite outcomes disagree on **207 fixtures**; V6 gets 81 of those outcomes right and 126 wrong. This is the main blending autopsy: the market can overturn a useful xG outcome, while the xG grid can also select an exact cell that loses points within the locked outcome.

### Predicted versus actual outcome

Rows are V6 predicted H/D/A; columns are actual H/D/A. Counts include all 722 scored fixtures.

| V6 prediction \ Actual | Home | Draw | Away | Row total |
|---|---:|---:|---:|---:|
| Home | 212 | 89 | 100 | 401 |
| Draw | 2 | 0 | 1 | 3 |
| Away | 89 | 77 | 152 | 318 |

The draw result is the largest autopsy finding: **V6 predicts only three draws and gets zero correct, missing all 166 actual draws**. The per-actual-outcome comparison shows the trade-off rather than hiding it behind the aggregate OHR:

| Actual outcome | Fixtures | Legacy correct | V5 correct | V6 correct |
|---|---:|---:|---:|---:|
| Home | 303 | 176 | 177 | 212 |
| Draw | 166 | 30 | 1 | 0 |
| Away | 253 | 108 | 153 | 152 |

V6 gains 36 home and 44 away correct outcomes relative to Legacy, but loses 30 draw correct outcomes. V5 already has only one correct draw, so the draw collapse is not attributable to the market blend alone.

### Fixture examples

These examples are drawn from the generated report; `--detail` prints every scored fixture and its market timestamp/provenance.

| Fixture | Actual | Legacy | V5 | V6 | Autopsy |
|---|---|---|---|---|---|
| Southampton v Man Utd | 1–1 | 1–2 | 0–1 | 1–2 | V6 locks Away and misses the draw |
| Chelsea v Sheffield United | 2–2 | 1–1 | 0–1 | 2–1 | Market-backed Home overturns the xG Away lean and misses the draw |
| Watford v Crystal Palace | 0–0 | 0–1 | 0–0 | 1–0 | V6 is worse than V5: exact draw becomes a miss |
| Sheffield United v Southampton | 0–1 | 1–0 | 0–1 | 2–1 | V6 locks Home and loses V5’s exact away hit |
| Arsenal v Spurs | 2–2 | 2–1 | 0–1 | 0–1 | V6 locks Away and misses the draw |

## Reproduce

```bash
npm run backtest:v6
npm run backtest:v6 -- --detail
npm run backtest:v6 -- --json-out=/tmp/v6-report.json
npm run backtest:v6 -- --require-targets
npm run backtest:v5
npm run backtest:v4
```

`--require-targets` exits 1 for this report because OHR is not above 60% and misses are not below 300. The JSON report contains all scored rows, paired comparisons, market provenance, outcome matrices, and bounded autopsy examples. The replay is read-only and does not fetch or write production forecasts.

## Verification (V6 checkpoint)

V7 was added afterward as a separate experimental arm; see `docs/v7-backtest.md` for the latest combined replay and full-suite counts. The V6 report itself remains unchanged.

- `tsc --noEmit`: passed.
- `eslint src --quiet`: passed.
- Focused V6 selector/archive/replay/server/route tests and existing V4/V5 regressions: **36 tests passed**.
- `git diff --check`: passed.
- V4 regression replay: **11,340 Legacy versus 11,360 global-EV points**, exit 0.
- Full `vitest run`: exits 1 only with the documented baseline failure identities. A read-only archive of `HEAD` and the current run both have the same five failed files: `src/app/api/fixtures/openfootball.test.ts`, `src/app/api/cron/settle/settle.grace.test.ts`, `src/app/api/cron/settle/settle.test.ts`, `src/app/api/cron/settle/watchdog.test.ts`, and the ESPN latency-breaker test in `src/lib/espn.test.ts`. The failure-identity sets compare equal with no additions or removals.
- Current full-suite count: **1,755 passed, 1 failed, 3 skipped** (1,759 total); baseline: **1,718 passed, 1 failed, 3 skipped** (1,722 total). The 37 additional passing tests are the V4/V5/V6 additions. This is the required identical-failure-set gate, not a clean-suite claim.
- `npm run backtest:v6 -- --require-targets`: exits 1 as expected because the measured OHR/miss targets are unmet.
