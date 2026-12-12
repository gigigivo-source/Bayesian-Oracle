# Phase 10 — Historical xG ingestion and replay

## Access and retention policy (audit 2026-12-12)

The football-data.co.uk results/odds snapshot is governed by the publisher's terms even when retrieved through a public GitHub mirror. The terms describe private/personal betting or academic research, restrict commercial and AI-training use, and limit automated downloads to at most twice weekly. The existing Phase 10 archive remains unchanged and is for local private/research backtests only; no new snapshots are added by this audit. Production routes no longer fetch the `.co.uk` data. Follow the source terms and cadence for any future manual fetch, and obtain separate permission before commercial use, AI training, or redistribution. Understat-derived data also has no SPDX licence declared; its source attribution and limitations below remain in force.

## Commands

```sh
# Download pinned public GitHub source blobs through the unauthenticated REST API.
npm run fetch:historical:xg

# Verify the manifest and hashes, join match xG to results, build point-in-time
# xG/xGA observations, load through Phase 8, then run the production replay.
npm run backtest:historical:xg
```

Both commands are local batch tooling. They require no API key, do not call the live prediction service, and do not change the live prediction engine or UI. `fetch:historical:xg -- --help` and `backtest:historical:xg -- --help` list the supported options.

The fetcher pins football-data results/odds to `Char2mant/futbol-veri-aynasi@f163b2d94d5af620fecbfc44b1563fe43919a6e1` and shot-level Understat data to `douglasbc/scraping-understat-dataset@87960c218d873b63daabdd851e93adbecab77faa`. It verifies Git blob IDs and byte lengths before parsing, then records SHA-256 digests, row counts, source paths, attributions, and feature policy in `data/historical/phase10/manifest.json`. It does not preserve the larger raw shot CSVs; their immutable source commit/blob IDs and hashes are retained alongside the match-level xG CSV.

## Merge and feature rules

- Match xG is the sum of Understat shot-level xG for each team; xGA is the opposing team's summed shot xG.
- A match joins only within the same season and division, with normalized ordered team names and a kickoff calendar date within one day. Exact-date candidates take precedence. The join aborts on missing/ambiguous matches, reused xG rows, or a final-score mismatch.
- For a replayed fixture, features use up to the five most recent prior completed matches for each team, require at least three, and exclude any match completed less than three hours before the fixture's prediction cutoff. The fixture's own xG is never included.
- The xG observations are passed through the existing Phase 8 `python_scraper_snapshots` loader. The loader validates canonical fixture identity, Understat provenance, and as-of cutoffs. The same Phase 8 replay receives actual historical results and entry/closing odds from the pinned football-data CSVs.
- Closing odds have source-reported C-suffixed prices but no source quote timestamps. Phase 8 infers timing for replay ordering; CLV is therefore price-based with inferred timestamps.

The default replay output is `data/historical/phase10/merged-historical-xg.json.gz`, a gzip-compressed Phase 8-validated dataset containing fixtures, results, odds, and the accepted pre-match observations. Use `gzip -dc` to inspect it. `--merged-out=...json` writes plain JSON instead. Reports are written to `backtest-report.json` and `backtest-report.md` in the same directory.

## Verified run and limitations

The pinned Understat-derived GitHub snapshot covers only the `1920` (2019–20) and `2021` (2020–21) seasons for `E0`, `SP1`, `D1`, `I1`, and `F1`. All 3,551 match-xG rows joined to 3,551 Phase 8 fixtures/results with matching scores. The loader accepted 13,472 Understat rolling observations across 3,368 fixtures with pre-match features. The source files contained 113,531 decision odds and 113,587 closing odds.

The unchanged production Oracle replay qualified **zero picks** across the 3,551 fixtures. Consequently, Oracle ROI, Yield, and CLV are reported as **N/A** (zero settled picks and zero CLV comparisons), not as zero-percent performance. Per-season metrics are also N/A for both `1920` and `2021`. No separate bookmaker or synthetic benchmark is relabelled as xG-driven Oracle performance.

This source does **not** provide verified xG for the Phase 9 archive's `2324`–`2526` seasons. Those preserved seasons remain unenriched; the Phase 10 report keeps the two data scopes separate instead of filling or implying missing xG. The Understat-derived source repository declares no SPDX license. Attribution is retained, and this archive makes no public-domain or open-license claim; review source terms before redistributing the derived data.

See `data/historical/phase10/backtest-report.md` for the per-competition merge coverage and replay results, and `data/historical/phase10/backtest-report.json` for the machine-readable settled-pick ledger and loader metadata.
