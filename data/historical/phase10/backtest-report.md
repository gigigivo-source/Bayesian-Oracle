# Phase 10 — Historical Understat xG backtest

Generated: 2026-12-08T18:14:01.803Z

## Source coverage and merge validation

Seasons: 1920, 2021
Divisions: E0, SP1, D1, I1, F1
Fixtures loaded through the Phase 8 historicalLoader: 3551
Understat match-xG rows: 3551
Fixtures with point-in-time rolling xG/xGA features: 3368
Understat observations accepted by the Phase 8 loader: 13472
Phase 8 actual results: 3551; decision / closing odds quotes: 113531 / 113587

| Season | Division | Fixtures | xG rows joined | Prematch feature fixtures | Settled Oracle bets |
|---|:---:|---:|---:|---:|---:|
| 1920 | E0 | 380 | 380 | 350 | 0 |
| 1920 | SP1 | 380 | 380 | 350 | 0 |
| 1920 | D1 | 306 | 306 | 279 | 0 |
| 1920 | I1 | 380 | 380 | 350 | 0 |
| 1920 | F1 | 279 | 279 | 249 | 0 |
| 2021 | E0 | 380 | 380 | 372 | 0 |
| 2021 | SP1 | 380 | 380 | 372 | 0 |
| 2021 | D1 | 306 | 306 | 300 | 0 |
| 2021 | I1 | 380 | 380 | 371 | 0 |
| 2021 | F1 | 380 | 380 | 375 | 0 |

## Production Oracle results

- Prediction path: oracle
- Fixtures replayed: 3551
- Betting-qualified picks: 0
- Unsettled qualified picks: 0
- Settled bets: 0 (wins 0, losses 0, pushes 0)
- Flat stake / net profit: 0 / 0 units
- ROI: N/A
- Yield: N/A
- Mean odds-based CLV: N/A (0 comparisons)

The unchanged production Oracle qualified no settled picks on this reconstructed sample. ROI, Yield, and CLV are not inferred from zero settled observations.

## Production Oracle results by enriched season

| Season | Fixtures | xG matches joined | Prematch feature fixtures | Qualified picks | Settled | ROI | Yield | Mean CLV (samples) |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| 1920 | 1725 | 1725 | 1578 | 0 | 0 | N/A | N/A | N/A (0) |
| 2021 | 1826 | 1826 | 1790 | 0 | 0 | N/A | N/A | N/A (0) |

Per-season ROI and Yield use settled production-qualified picks only. Mean CLV is calculated from the same settled picks' matched entry/closing quotes; zero settled bets are reported as N/A, not 0%.

## Point-in-time feature construction and limitations

- Match xG is the sum of shot-level Understat xG for each team; xGA is the opponent's summed shot xG. Each fixture feature is the mean of up to the previous 5 completed matches, requiring at least 3; a 3-hour buffer excludes matches that may not have finished by the decision cutoff. The current fixture's xG is never used for its own prediction.
- The available pinned Understat snapshot contains complete match coverage for 2019–20 and 2020–21 in these five top divisions. It does not provide verified xG for the Phase 9 2023–26 files; those seasons are not silently filled or conflated with this report.
- Team names, kickoff dates, and final scores were checked against the football-data.co.uk mirror; the merge aborts on ambiguous joins or score mismatches. Odds and final scores are read from the original football-data CSVs via the Phase 8 loader.
- Results and odds are from https://github.com/Char2mant/futbol-veri-aynasi at commit `f163b2d94d5af620fecbfc44b1563fe43919a6e1`; source blobs were fetched from the public GitHub REST API without an API key.
- Closing prices are source-reported C-suffixed odds, while the CSVs do not provide quote timestamps. The Phase 8 replay infers quote timing for ordering; CLV is therefore price-based with inferred timing.
- xG values are archived from https://github.com/douglasbc/scraping-understat-dataset at commit `87960c218d873b63daabdd851e93adbecab77faa`. The source repository declares no license; attribution is retained and this archive makes no public-domain or open-license claim.
- ROI and Yield use one flat unit per settled pick and are net profit divided by settled stake. CLV is `(entry odds / closing odds - 1) × 100`. This is a historical backtest, not a betting recommendation.

## Artifacts

- Source manifest: `data/historical/phase10/manifest.json`
- Merged loader-validated dataset: `data/historical/phase10/merged-historical-xg.json.gz`
- Machine-readable report and settled-pick ledger: `data/historical/phase10/backtest-report.json`
- This report: `data/historical/phase10/backtest-report.md`
