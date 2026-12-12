# Phase 9 — Public historical CSV fetch and replay

## Access and retention policy (audit 2026-12-12)

Football-Data.co.uk's official terms describe use for private/personal betting or academic research, restrict commercial and AI-training use, and limit automated downloads to at most twice weekly. Public access without a key is not a general commercial or redistribution licence. The decision for this repository is to keep the existing checked-in archive and manifests unchanged for local private/research backtests only; this audit does not regenerate or add archive files. Automatic `.co.uk` fixture/result pulls have been removed from production routes. Future manual archive fetches must follow the source's terms and cadence; obtain separate permission before commercial use, AI training, or redistribution. The archive remains attributed and does not claim a public-domain licence.

## Source and archive

Phase 9 downloads original football-data.co.uk-format CSVs through the unauthenticated GitHub REST API from the public mirror [`Char2mant/futbol-veri-aynasi`](https://github.com/Char2mant/futbol-veri-aynasi), pinned to commit `2045659b042b705b79f7e05040421ee8c5929906`. The mirror README attributes the CSVs to football-data.co.uk; the official source URL pattern is `https://www.football-data.co.uk/mmz4281/{season}/{division}.csv`. No API key is used. The downloaded files are preserved byte-for-byte and their SHA-256 hashes and Git blob identifiers are recorded in `data/historical/manifest.json`.

The mirror states that rights to the CSV data remain with football-data.co.uk; the archive preserves source attribution and does not claim public-domain licensing. The checked-in archive contains the last three completed seasons in the snapshot and six divisions:

- Seasons: `2324` (2023-24), `2425` (2024-25), `2526` (2025-26)
- Divisions: `E0`, `E1`, `SP1`, `I1`, `D1`, `F1`
- CSVs: `data/historical/football-data/{season}/{division}.csv` (18 files, 3.4 MB total)
- Manifest: `data/historical/manifest.json`

All 6,912 source rows loaded as fixtures with final scores; none were skipped. The loader recognized 187,224 decision-phase odds quotes and 187,268 closing-phase odds quotes across the files.

## Commands and implementation

```sh
# Fetch the default 18 files; no credentials required.
npm run fetch:historical

# Fetch a chosen subset/season range.
npm run fetch:historical -- --seasons=2324,2425,2526 --leagues=E0,E1,SP1,I1,D1,F1

# Checksum-verify, normalize through the Phase 8 loader, and replay.
npm run backtest:historical:archive
```

- `scripts/fetch-historical.ts` is the CLI.
- `src/lib/backtest/historicalFetcher.ts` fetches a pinned Git tree and blobs from `api.github.com`, saves the original CSV bytes, and runs each file through `loadHistoricalBacktestFile` to validate and return the canonical fixtures/results/odds.
- `src/lib/backtest/historicalArchive.ts` verifies each file against the manifest, loads it through the Phase 8 loader, and reconstructs point-in-time Academy observations across the combined seasons without admitting same-day date-only outcomes.
- `scripts/backtest-historical-archive.ts` runs the unchanged production `runBacktest` path and a separate, explicitly labelled Bet365 market-favorite benchmark using the same Phase 8 replay and settlement engine.
- `src/lib/backtest/historicalFetcher.test.ts` mocks the public API response, verifies no Authorization header is sent, checks the raw CSV is written, and asserts canonical fixture, result, and closing-odds parsing. `historicalArchive.test.ts` covers manifest checksum validation and archive ingestion.

## Report

The generated detailed report is `data/historical/backtest-report.md`; `data/historical/backtest-report.json` contains the machine-readable summary and settled-pick ledger.

| Replay | Bets settled | Wins / losses | Net profit | ROI | Yield | Mean odds-based CLV |
|---|---:|---:|---:|---:|---:|---:|
| Production-qualified Oracle | 0 | 0 / 0 | — | N/A | N/A | N/A |
| Bet365 market-favorite benchmark | 6,912 | 3,624 / 3,288 | -268.96 units | -3.8912% | -3.8912% | -0.0500% (6,912 comparisons) |

The production Oracle produced zero betting-qualified picks on this source, so the report does **not** infer Oracle ROI, Yield, or CLV from an empty sample. The source has actual scores and bookmaker odds but no verified xG observations that meet the engine's advanced-stat provenance gate.

The nonzero row is a genuine historical **market baseline**, not Oracle performance: for each match it selects the lowest-priced outcome from Bet365's actual non-C 1X2 prices, stakes one flat unit, and settles using the source final score. The replay uses only Bet365 entry prices and matching Bet365 C-suffixed closing prices. No prediction is selected using a result or closing price. This baseline is descriptive, not a betting recommendation.

ROI and Yield are net profit divided by flat stake, as in the Phase 8 metrics. CLV is `(entry odds / closing odds - 1) × 100`. The CSVs do not carry quote timestamps: entry/close timestamps are inferred by the Phase 8 loader for replay ordering (30-minute lead and one millisecond pre-kickoff, respectively), while the closing **prices** are the source-reported C-suffixed fields. Source kickoff clocks are interpreted using the league-specific IANA timezone in the manifest. These limitations are included in the generated report.
