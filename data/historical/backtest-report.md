# Phase 9 — Real historical CSV replay

Generated: 2026-12-08T17:34:54.755Z
Archive: `data/historical`
Seasons: 2324, 2425, 2526<br>
Divisions: E0, E1, SP1, I1, D1, F1

## Source and coverage

Original data source: [football-data.co.uk](https://www.football-data.co.uk/); public, no-auth mirror: [https://github.com/Char2mant/futbol-veri-aynasi](https://github.com/Char2mant/futbol-veri-aynasi) at commit `2045659b042b705b79f7e05040421ee8c5929906`. Each downloaded file is checksum-verified against `manifest.json`. The original CSV bytes are retained under `data/historical/football-data/`.

Loaded 6912 of 6912 CSV rows; 0 rows were omitted by the Phase 8 loader. Skipped-row counts: none.
Canonical actual results: 6912; decision odds quotes: 187224; closing odds quotes: 187268.

| CSV path | Season | Division | Fixtures loaded | Rows skipped | Entry odds quotes | Closing odds quotes |
|---|---:|:---:|---:|---:|---:|---:|
| `data/historical/football-data/2324/E0.csv` | 2324 | E0 | 380 | 0 | 11592 | 11564 |
| `data/historical/football-data/2324/E1.csv` | 2324 | E1 | 552 | 0 | 16938 | 16902 |
| `data/historical/football-data/2324/SP1.csv` | 2324 | SP1 | 380 | 0 | 11558 | 11557 |
| `data/historical/football-data/2324/I1.csv` | 2324 | I1 | 380 | 0 | 11530 | 11536 |
| `data/historical/football-data/2324/D1.csv` | 2324 | D1 | 306 | 0 | 9248 | 9250 |
| `data/historical/football-data/2324/F1.csv` | 2324 | F1 | 306 | 0 | 9306 | 9306 |
| `data/historical/football-data/2425/E0.csv` | 2425 | E0 | 380 | 0 | 9932 | 9938 |
| `data/historical/football-data/2425/E1.csv` | 2425 | E1 | 552 | 0 | 14601 | 14616 |
| `data/historical/football-data/2425/SP1.csv` | 2425 | SP1 | 380 | 0 | 9869 | 9877 |
| `data/historical/football-data/2425/I1.csv` | 2425 | I1 | 380 | 0 | 9935 | 9944 |
| `data/historical/football-data/2425/D1.csv` | 2425 | D1 | 306 | 0 | 7971 | 7981 |
| `data/historical/football-data/2425/F1.csv` | 2425 | F1 | 306 | 0 | 7985 | 7995 |
| `data/historical/football-data/2526/E0.csv` | 2526 | E0 | 380 | 0 | 9468 | 9449 |
| `data/historical/football-data/2526/E1.csv` | 2526 | E1 | 552 | 0 | 13521 | 13583 |
| `data/historical/football-data/2526/SP1.csv` | 2526 | SP1 | 380 | 0 | 9353 | 9366 |
| `data/historical/football-data/2526/I1.csv` | 2526 | I1 | 380 | 0 | 9401 | 9400 |
| `data/historical/football-data/2526/D1.csv` | 2526 | D1 | 306 | 0 | 7499 | 7490 |
| `data/historical/football-data/2526/F1.csv` | 2526 | F1 | 306 | 0 | 7517 | 7514 |

## Production-qualified Oracle replay

- Fixtures replayed: 6912
- Betting-qualified Oracle picks: 0
- Unsettled qualified picks: 0
- Settled bets: 0
- ROI / Yield: N/A / N/A
- Mean CLV: N/A (0 comparisons)

The unchanged production Oracle qualification gate returned no settled bets on this source. No qualified-strategy ROI or CLV is inferred from zero observations.

## Bet365 market-favorite benchmark (actual prices and outcomes; not Oracle performance)

- Fixtures replayed: 6912
- Fixtures with all three Bet365 non-C 1X2 prices: 6912
- Fixtures without a complete Bet365 1X2 triple: 0
- Favorite selections: Away 2240, Home 4668, Draw 4
- Bets passed to settlement: 6912
- Settled bets: 6912 (wins 3624, losses 3288, pushes 0)
- Flat stake / net profit: 6,912 units / -268.96 units
- ROI / Yield: -3.8912% / -3.8912%
- Mean odds-based CLV: -0.0500% (6912 matched quote comparisons)
- Unsettled bets: none

This benchmark selects the lowest-priced outcome among Bet365's actual non-C home/draw/away odds for each fixture, then settles against the CSV's actual final score. The Phase 8 replay uses Bet365 entry and same-book C-suffixed closing quotes only. It is a descriptive bookmaker-favorite baseline, not the Bayesian Oracle's prediction or an approved betting strategy.

## Pricing and timing assumptions

- Results are the source CSV's final home/away scores (FTHG/FTAG); settlement uses the existing Phase 8 market evaluator.
- ROI and Yield use one flat unit per settled pick and are both net profit divided by total stake, matching the Phase 8 metrics contract. CLV is `(entry odds / closing odds - 1) × 100`.
- The source files do not include quote timestamps. The loader's 30-minute decision cutoff and pre-kickoff close timestamps are inferred for replay ordering; closing prices themselves are the source-reported closing columns. Kickoff clocks are parsed in each league's manifest timezone. Rows with invalid/missing kickoff times are skipped, not assigned invented times.
- The files contain historical match statistics and odds, but no verified xG observations. The production Oracle gate is therefore allowed to remain no-data/rank-only when its required advanced-stat provenance is absent.

## Artifacts

- Manifest: `data/historical/manifest.json`
- Machine-readable report and settled-pick ledger: `data/historical/backtest-report.json`
- This report: `data/historical/backtest-report.md`
