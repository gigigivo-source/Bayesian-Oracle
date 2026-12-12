# Phase 6 — Python bypass and Market Wing

## Python source bypass

`src/lib/data/pythonScraperAdapters.ts` launches the fixed repository scripts with `spawn(..., shell: false)`. The fixture request is sent on stdin, stdout is limited to one megabyte and must contain a JSON object, and execution is bounded by the existing three-second source ceiling. Script failures stay structured; stderr and provider URLs are not surfaced to callers.

Configure an authorized public JSON endpoint with one or both pairs:

- `SOCCERDATA_BYPASS_URL` / `SOCCERDATA_BYPASS_TOKEN`
- `QIUXIAOCE_BYPASS_URL` / `QIUXIAOCE_BYPASS_TOKEN`

The runner uses the fixed `python3` executable. Production URLs must use HTTPS. The scripts make one request and do not retry a 403 or attempt to work around access controls. The orchestrator runs a configured adapter only for still-missing team fields after a primary REST adapter reports HTTP 403; other HTTP statuses do not activate this fallback. Results are tagged with `fetch_method: "python_scraper"`.

The endpoint receives `event_id`, `league`, `home`, `away`, `date`, and `fields` query parameters. The JSON response can wrap its data in `data`; the bridge accepts either `home`/`away` objects or a `teams` array. Values need explicit measurement-basis metadata. For example:

```json
{
  "measurement_basis": "season_average",
  "as_of_date": "2026-12-05",
  "sample_size": 9,
  "home": { "team_xG": { "value": 1.53, "measurement_basis": "season_average", "sample_size": 9 } },
  "away": { "team_xG": { "value": 1.16, "measurement_basis": "season_average", "sample_size": 9 } }
}
```

Both `scripts/bypass_soccerdata.py` and `scripts/bypass_qiuxiaoce.py` use the shared normalizer in `scripts/_bypass_json.py`. Unsupported/missing metrics are omitted rather than fabricated. A denied provider response is emitted as parseable JSON with `http_status: 403`.

## Oddsmagnet

The optional Oddsmagnet module is retained as an **unwired** provider adapter; no production caller is present in this checkout:

- `ODDSMAGNET_API_URL` / `ODDSMAGNET_API_KEY` / optional `ODDSMAGNET_AUTH_HEADER`

If a caller is added, the adapter requires HTTPS outside loopback tests and limits requests to future pre-match fixtures with event, league, team, and date query parameters. The default authorization header is `Authorization: Bearer <key>`; set the optional header variable to `x-api-key` only if required by the provider's documented contract. MoviOdds support and its configuration have been removed.

Provider payloads may contain `markets` (or `odds`, `lines`, or `prices`) with outcomes, opening/current prices, timestamps, and provider-reported betting splits. The normalizer converts American odds to decimal, calculates signed odds movement and implied-probability change, and derives ticket/handle shares only from supplied percentages or counts. The normalized quotes and splits are retained on `OracleResult.marketWing`; current prices are also merged with other real bookmaker quotes. Recent movement is passed into the Oracle ranking context used by Hybrid C. No prices or betting splits are synthesized when a provider is unconfigured or unavailable.

## Validation

The tests execute both Python entrypoints against a local mocked HTTP provider, exercise a mocked REST 403 followed by the actual Python process, verify strict provenance, and test odds movement, betting-split arithmetic, provider 403 handling, and Hybrid C price/context integration. They do not require live provider API keys.

See [`phase6-sample-execution.log`](./phase6-sample-execution.log) for an observed mocked integration run.
