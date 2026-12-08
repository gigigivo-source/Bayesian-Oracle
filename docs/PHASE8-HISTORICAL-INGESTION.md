# Phase 8 — Real Historical Ingestion

## Local-only pipeline

`src/lib/backtest/historicalLoader.ts` reads files from disk only. It does not fetch GitHub, StatsBomb, football-data.co.uk, or any other provider. The loader recognizes:

- **football-data.co.uk-format CSV**: `Div`, `Date`, `Time`, `HomeTeam`, `AwayTeam`, `FTHG`, `FTAG`, result box-score columns, 1X2 bookmaker columns (`B365H/D/A`, `AvgH/D/A`, etc.), matching `C`-suffixed close columns (`B365CH/CD/CA`, `AvgCH/CD/CA`), and common totals columns such as `Avg>2.5` / `AvgC>2.5`.
- **StatsBomb Open Data matches JSON**: a raw `matches/*.json` array or `{ "matches": [...] }` wrapper. Match IDs, competition/season names, home/away teams, kickoff, and final scores are mapped. An optional local events directory (named `{match_id}.json`) adds per-match xG by summing identity-matched `Shot.shot.statsbomb_xg` values when every encountered shot has a valid team and xG. The loader cannot independently verify that an event file is complete. Those xG values are then averaged point-in-time through Oracle Academy. StatsBomb match metadata does not supply bookmaker prices; closing odds must come from a separate local normalized-odds JSON file if available.
- **Canonical backtest JSON**: a fixture array or `{ "fixtures": [...], "odds": [...], "results": [...] }`, validated by the existing strict ingestion boundary.

Normalized odds and results can be supplied as local JSON arrays via `--odds` and `--results`. IDs must match the fixture IDs emitted by the source mapper. For StatsBomb, pass a local event directory with `--statsbomb-events`; no event files are fetched. The common three-file JSON layout is supported by using the fixture JSON as the positional match file and passing the odds/results sidecars.

Example:

```sh
npm run backtest:historical -- ./data/E0.csv --timezone=Europe/London --lead-minutes=30
npm run backtest:historical -- ./data/statsbomb/matches/2/27.json \
  --format=statsbomb-matches-json --league=eng.1 --league-name="Premier League" \
  --timezone=Europe/London --statsbomb-events=./data/statsbomb/events \
  --odds=./data/normalized-odds.json
```

The command prints ingestion diagnostics and the financial summary, not the full per-bet report. `loadHistoricalBacktestFiles` is also exported for programmatic use. The loader is Node-only; do not import it into a browser bundle.

## Provenance and point-in-time rules

- Structure detection is **not source-authenticity verification**. A correctly shaped file is not proof that it came from the named publisher; keep the original file and its provenance with your run artifacts.
- CSV and StatsBomb clocks do not contain an offset in these formats. `source_timezone` defaults to UTC and is reported as an assumption; set the correct IANA timezone for the source. Rows with missing kickoff time are skipped unless `default_kickoff_time` is explicitly configured. These source structures may not expose a neutral-site flag; missing flags are normalized to `false` with a warning.
- When a source has no decision timestamp, `prediction_at` is configured as kickoff minus 30 minutes by default. The field is tagged `inferred-lead-time`. Odds columns contain no quote timestamps: paired non-`C` columns are used as decision prices and timestamped at that configured cutoff; `C` columns are used as closing prices and timestamped one millisecond before kickoff. Both quote timestamps are tagged as inferred. The exact source columns are retained on each quote.
- A CSV with only unlabelled odds columns contributes no odds by default. `--single-snapshot-phase=decision|closing` is an explicit operator assertion and must only be used when the file's odds timing is known. The loader never silently labels one snapshot as both decision and close.
- Match results are converted to Oracle Academy history with **date-only availability** when the source has no completion timestamp. The Academy excludes same-day date-only results, so a target match cannot use its own score or another result whose within-day ordering is unknown. Optional Phase 4 history accepts the existing Academy `records` shape or Phase 4 `HistoricalMatch` rows.
- Optional archived Python-scraper JSON snapshots (Phase 6 `soccerdata`/`qiuxiaoce` or Phase 10 Understat) are accepted only when canonical identity, recognized source provenance, `fetch_method: "python_scraper"`, and cutoff time all validate. Observations fetched after `prediction_at` or whose `as_of_date` is later than the replay date are discarded. No scraper process or API request is launched.
- Final scores, closing prices, and post-match box scores remain outside the Oracle prediction context. Every fixture still runs through the existing `oracleOrchestrator`; the Oracle ranking path is synchronous and uses local replay inputs only.
- ROI/Yield use the **decision/entry odds** and actual result; the closing quote is reserved for CLV. Flat-stake ROI and Yield therefore share the same denominator. Odds-based CLV is `(decision odds / closing odds - 1) × 100` and requires comparable same-book prices.

## 50-fixture sample report — mocked mechanics, not verified performance

The inventory performed for this phase found no local football-data CSV, StatsBomb archive, or configured database history. The checked-in `src/lib/data/__fixtures__/oracleAcademy-history.json` is a test fixture, not verified historical evidence. Therefore no real historical performance result is claimed.

The 50-fixture test in `src/lib/backtest/historicalLoader.test.ts` generates **mock rows in the football-data.co.uk CSV structure** (`Div`, `Date`, `Time`, `FTHG`, `FTAG`, `B365H/D/A`, `B365CH/CD/CA`, and `Avg` totals columns) and a deliberately injected home-win pick. It exists only to exercise the parser, replay boundary, settlement, ROI/Yield, and CLV calculations.

| Measure | Mocked sample |
|---|---:|
| Fixtures / local Oracle orchestrator requests | 50 / 50 |
| Injected qualified picks / settled bets | 50 / 50 |
| Wins / losses / pushes | 28 / 22 / 0 |
| Stake | 50 units (1 per pick) |
| Decision / closing price | 2.10 / 2.00 decimal |
| Net profit at decision price | +8.8 units |
| ROI / Yield | +17.6% / +17.6% |
| Mean odds-based CLV | +5.0% (50 comparisons) |

**These are deliberately generated test values, not observed matches or verified Oracle performance.** The mock does not support a profitability claim.

## Tests

- `src/lib/backtest/historicalLoader.test.ts` — football-data CSV mapping, closing-price provenance, DST ambiguity handling, StatsBomb match/event JSON and local shot xG, Academy point-in-time averaging, archived Phase 6 and Phase 10 Understat snapshots, network-free replay, and the 50-row mocked sample.
- `src/lib/backtest/ingestion.test.ts` — strict normalized-schema and look-ahead validation.
- `src/lib/backtest/metrics.test.ts` — result settlement, entry-price profit, ROI/Yield, and CLV arithmetic.
