# Global-EP — coherent-grid experiment

## Status

Global-EP is implemented as a separate experimental selector and read-only replay arm. It does **not** enable a production route, persistence namespace, or a multi-pick submission. V4, V5, V6, and V7 baseline selector/replay files were not edited for this experiment.

The arm does **not** beat V6 under the confirmed **20 exact / 10 outcome-only / 0 miss** scoring rule. On the same 722 eligible fixtures it scores **4,390 points versus V6’s 4,400**, with **73 exact hits versus 76**. Its OHR is slightly higher, but the points and exact-hit changes are not statistically significant. It is therefore not promoted.

The archived xG values are rolling Understat prior-match `team_xG` observations, explicitly a proxy rather than a verified canonical pre-kickoff engine snapshot. Archived odds are exact-fixture, same-book, decision-phase quotes; inferred timestamps remain inferred. These are descriptive proxy-replay results, not independent out-of-sample validation.

## Selector contract

For each fixture, Global-EP uses the same normalized Dixon–Coles grid and input validation as V6, with `rho = -0.1` and a maximum of 10 goals per side by default. Let:

- `p(s)` be the normalized xG probability of scoreline `s`;
- `q(o)` be the xG grid’s inclusive probability for outcome `o` (`H`, `D`, or `A`);
- `m(o)` be V6’s normalized, de-vigged same-book market probability for `o`.

Each market outcome is allocated proportionally across its own xG cells:

```text
marketConditional(s) = m(outcome(s)) * p(s) / q(outcome(s))
blendedCell(s)       = 0.5 * p(s) + 0.5 * marketConditional(s)
P(exact = s)         = blendedCell(s) / sum(blendedCell over all cells)
P(outcome = o)       = sum(P(exact = s) for s with outcome(s) = o)
EP(s)                = 10 * P(outcome = outcome(s)) + 10 * P(exact = s)
```

The final cell distribution is normalized, every scoreline is ranked globally by EP, and the single highest-EP scoreline is returned. There is no V6 outcome lock, Legacy tier, Safety Net fallback, ZIP adjustment, or Top-3 cluster. The outcome totals are the 50/50 xG/market blend by construction (up to floating-point normalization).

If an outcome has zero xG mass but positive market mass, proportional allocation is undefined. The selector returns no pick and fails closed rather than inventing a uniform allocation or changing the outcome blend. No such degenerate rows occurred in the 722-fixture replay.

The generator emits one prediction with `Target_Pts = 20`. Consolation awards are not modeled: exact = 20, outcome-only = 10, and miss = 0 for both selection EV and replay scoring.

## Overall replay result

Fixtures represented: **760**. Paired eligible fixtures: **722**. Skipped: **38** (all `pre_match_xg_unavailable` in this run). All four arms below use exactly the same eligible rows. V5’s Safety Net was applied on 613/722; it is not part of Global-EP.

| Arm | Total Points | Exact Hits | Outcome-only Hits | Misses | Correct Outcomes | Outcome Hit Rate |
|---|---:|---:|---:|---:|---:|---:|
| Legacy rule tree | 3,890 | 75 | 239 | 408 | 314 | 43.49% |
| V5 xG + Safety Net | 3,950 | 64 | 267 | 391 | 331 | 45.84% |
| V6 Hybrid Market | 4,400 | 76 | 288 | 358 | 364 | 50.42% |
| **Global-EP coherent grid** | **4,390** | **73** | **293** | **356** | **366** | **50.69%** |

Global-EP gains **500 points over Legacy** and **440 points over V5**, but loses **10 points versus V6**. The change from V6 is: **−3 exact hits**, **+5 outcome-only hits**, and **−2 wrong-outcome misses**.

### Paired points inference

Differences are Global-EP minus the named comparator. Confidence intervals use the paired Student-t calculation already used by the V4–V7 replays; p-values are descriptive for this proxy replay.

| Comparison | Mean points/fixture | 95% CI | p | Significant improvement? |
|---|---:|---:|---:|---|
| Global-EP − Legacy | +0.6925 | [0.1305, 1.2545] | 0.015797 | Yes, in this proxy |
| **Global-EP − V6** | **−0.0139** | **[-0.1443, 0.1166]** | **0.834994** | **No** |
| Global-EP − V5 | +0.6094 | [0.2176, 1.0012] | 0.002343 | Yes, in this proxy |

### Paired Outcome Hit Rate inference

For each Global-EP-versus-comparator row, the discordant counts are **comparator-only correct / Global-EP-only correct**.

| Comparison | OHR difference | Discordant counts | Exact McNemar p |
|---|---:|---:|---:|
| Global-EP − Legacy | +7.2022 pp | 82 / 134 | 0.000492 |
| **Global-EP − V6** | **+0.2770 pp** | **6 / 8** | **0.790527** |
| Global-EP − V5 | +4.8476 pp | 24 / 59 | 0.000155 |

### Paired exact-hit inference

The discordant counts are **comparator-only exact / Global-EP-only exact**.

| Comparison | Exact-hit difference | Discordant counts | Exact McNemar p |
|---|---:|---:|---:|
| Global-EP − Legacy | −2 hits | 53 / 51 | 0.921949 |
| **Global-EP − V6** | **−3 hits** | **3 / 0** | **0.250000** |
| Global-EP − V5 | +9 hits | 37 / 46 | 0.379999 |

## Autopsy against V6

Global-EP has **356 wrong-outcome misses**, **293 correct-outcome/wrong-exact-score results**, and **73 exact hits**. Relative to V6 it is better on **8** fixtures, worse on **6**, and unchanged on **708**.

It changes **17 picks**, and all 17 also change the predicted outcome. Across the full replay it gains **8** V6 outcomes and loses **6**. Three V6 exact hits are lost and Global-EP gains no additional exact hits relative to V6.

### Home / Away / Draw effects

| Actual outcome | Fixtures | V6 correct | Global-EP correct | Change |
|---|---:|---:|---:|---:|
| Home | 303 | 212 | 217 | **+5** |
| Draw | 166 | 0 | 1 | **+1** |
| Away | 253 | 152 | 148 | **−4** |
| **Total** | **722** | **364** | **366** | **+2** |

Thus the small OHR improvement comes from five additional correct Home outcomes and one Draw recovery, offset by four fewer correct Away outcomes. Global-EP does not solve the Draw problem: it recovers only **1 of 166 actual Draws**.

Predicted-versus-actual outcome matrix (rows are Global-EP predictions; columns are actual outcomes):

| Global-EP prediction \ Actual | Home | Draw | Away | Row total |
|---|---:|---:|---:|---:|
| Home | 217 | 88 | 100 | 405 |
| Draw | 3 | 1 | 5 | 9 |
| Away | 83 | 77 | 148 | 308 |

### Fixture examples

These examples come from the generated report; `--detail` prints every scored fixture.

| Fixture | Actual | Archived xG (home/away) | V6 | Global-EP | Autopsy |
|---|---|---:|---|---|---|
| Burnley v Norwich City | 2–0 | 0.900845 / 1.385671 | 0–1 (0 pts) | 1–0 (10 pts) | Correct Home outcome gained |
| Newcastle v Crystal Palace | 1–0 | 0.729284 / 0.608316 | 1–0 (20 pts) | 0–0 (0 pts) | Exact and Home outcome lost |
| Everton v Leeds | 0–1 | 1.098468 / 1.613215 | 0–1 (20 pts) | 2–1 (0 pts) | Exact and Away outcome lost |
| West Bromwich Albion v Fulham | 2–2 | 0.970022 / 0.713027 | 1–0 (0 pts) | 0–0 (10 pts) | Correct Draw outcome recovered |

## Season split

| Season | Eligible / skipped | V6 points / exact / OHR | Global-EP points / exact / OHR | Global-EP − V6 points p | Exact-hit difference |
|---|---:|---:|---:|---:|---:|
| 2019–20 | 284 / 30 | 1,790 / 35 / 50.70% | 1,800 / 34 / 51.41% | 0.739524 | −1 |
| 2020–21 | 438 / 8 | 2,610 / 41 / 50.23% | 2,590 / 39 / 50.23% | 0.593550 | −2 |

Neither seasonal Global-EP-versus-V6 points comparison is significant. The overall OHR gain is therefore not evidence of a robust exact-score improvement.

## Reproduce

```bash
npm run backtest:global-ep
npm run backtest:global-ep -- --detail
npm run backtest:global-ep -- --json-out=/tmp/global-ep-report.json
npm run backtest:global-ep -- --require-significant-improvement
npm run backtest:global-ep -- --require-targets
```

The JSON report contains all scored rows, V6/Legacy/V5 summaries, paired points/OHR/exact comparisons, outcome matrices, Home/Away/Draw effects, market provenance, and bounded autopsy examples. The replay is read-only and does not fetch or write production forecasts.

`--require-significant-improvement` exits 1 because Global-EP does not significantly improve over V6. `--require-targets` also exits 1 because OHR is 50.69% (target above 60%) and misses are 356 (target below 300).

ZIP/joint low-score modeling remains a separate future experiment. No combined ZIP/cluster experiment is included here.

## Verification

- `npm run typecheck` (`tsc --noEmit`): passed.
- Targeted ESLint for the Global-EP selector, replay, tests, and CLI: passed.
- Focused Global-EP selector/replay and V6 regression tests: **8 tests passed** across 3 files; the broader V4–V7/Global-EP regression selection passed **83 tests across 9 files**.
- `git diff --check`: passed.
- V6 and V7 reports regenerated after the Global-EP work were **byte-identical** to their respective pre-change reports.
- Full current `vitest run`: **1,767 passed, 1 failed, 3 skipped**; **173 passed files, 5 failed files, 1 skipped file**.
- Read-only `git archive HEAD` baseline: **1,718 passed, 1 failed, 3 skipped**; **159 passed files, 5 failed files, 1 skipped file**.
- After ANSI normalization, the sorted failure identities are **byte-identical** between baseline and current (SHA-256 `7c574c7004e74c05b93c5836fad04ccfbfbda523bd7abc34ce57d334659d4695`). The five failures are the four pre-existing incomplete HTTP-mock suite loads and the existing ESPN latency-breaker test. This is a no-new-failure comparison, not a clean-suite claim.
