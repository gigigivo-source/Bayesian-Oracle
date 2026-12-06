# Football stats source coverage matrix

**Audit date:** 2026-12-05  
**Implementation references:** `src/lib/data/sources/index.ts`, each source's `*_CAPABILITIES` declaration, and `src/lib/data/types.ts`.

This matrix records what each normalizer can potentially contribute, not a promise that a field is present for every fixture. Provider payloads are sparse and may omit individual stats; a missing value remains `null` and can be filled by a later eligible source.

## Registered source order and capabilities

The default precedence is the merge order. `priorityLevels()` may fetch sources concurrently when their declared capabilities do not overlap, but results are merged in precedence order and the first non-null value for each team/field wins. Disabled entries remain in the configured order for diagnostics but make no network request.

| Default priority | Source / registry state | Eligible match scope and mode | Potential normalized fields |
|---:|---|---|---|
| 1 | **SportScore — enabled** | General football match feed; no state gate. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `corners`, `yellowCards`, `redCards`, `fouls`, `possession`, `passes`, `saves`, `throwIns`, `offsides`, `dribbling`, `aerialBattlesWon`, `interceptions` |
| 2 | **API-Football — enabled** | Key required; league mappings include the Big Five and UEFA Champions/Europa competitions. `pre` uses historical team statistics; `in`/`post` prefer match statistics. An explicit `post` with unavailable match stats does not substitute season averages. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `shotsOffTarget`, `blockedShots`, `corners`, `goalKicks`, `throwIns`, `freeKicks`, `penalties`, `yellowCards`, `redCards`, `fouls`, `offsides`, `possession`, `passes`, `passAccuracy`, `saves`, `goalsConceded`, `cleanSheet`, `dribbling`, `aerialBattlesWon`, `interceptions`, `tackles`, `clearances`, `avgCornersPerGame`, `avgCardsPerGame` |
| 3 | **OpenFootAPI — enabled** | Requires `OPENFOOT_API_KEY` and a non-empty event ID. Optional xG supplement. | `xg`, `xgPerShot` (only when total shots are also present in that response) |
| 4 | **StatsBomb — enabled** | Completed (`post`) matches in the supported top-five domestic leagues only; open-data event archive. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `shotsOffTarget`, `blockedShots`, `corners`, `goalKicks`, `throwIns`, `freeKicks`, `penalties`, `yellowCards`, `redCards`, `fouls`, `offsides`, `passes`, `passAccuracy`, `saves`, `goalsConceded`, `cleanSheet`, `dribbling`, `aerialBattlesWon`, `interceptions`, `tackles`, `clearances` |
| 5 | **datafc — enabled** | Inert until `DATAFCC_ENDPOINT` is configured; the endpoint is a self-hosted/sidecar integration. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `corners`, `yellowCards`, `redCards`, `fouls`, `possession`, `passes`, `saves`, `throwIns`, `offsides`, `dribbling`, `aerialBattlesWon`, `interceptions` |
| 6 | **worldcup2026 — enabled** | Completed fixtures only; gated to the FIFA World Cup league slugs (`fifa.world`, `fifa.worldcup`). | `goals`, `goalsConceded`, `cleanSheet` |
| 7 | **FBref — disabled** | Not registered; no request is made. If re-enabled, the handler has Big-Five schedule mappings plus additional competition ids. | `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `blockedShots`, `corners`, `fouls`, `possession`, `passes`, `passAccuracy`, `tackles`, `interceptions`, `clearances`, `dribbling`, `yellowCards`, `redCards`, `saves`, `offsides`, `aerialBattlesWon`, `avgCornersPerGame`, `avgCardsPerGame` |
| 8 | **TheSportsDB — enabled** | Uses event stats when available. Pre-match and state-unknown requests may use recent-result goal averages; explicit `in`/`post` requests do not substitute those averages when event stats are missing. Uses the public test key when `THESPORTSDB_KEY` is unset (rate-limited). | `goals`, `goalsConceded`, `cleanSheet`, `shots`, `corners`, `yellowCards`, `redCards`, `fouls`, `saves` |
| 9 | **Understat — enabled** | Completed (`post`) Big-Five league matches only; event xG/shot data, not a pre-match season-average source. | `goals`, `xg`, `xgPerShot`, `shots` |
| 10 | **OpenLigaDB — enabled** | Completed (`post`) matches in the mapped German leagues (`ger.1`, `ger.2`, `ger.3`); score-only event mapping. | `goals`, `goalsConceded`, `cleanSheet` |
| 11 | **Highlightly — enabled** | Requires `HIGHLIGHTLY_KEY`; match lookup is by event ID. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `possession` |
| 12 | **GitHubDatasets — disabled** | Not registered; no request is made. Historical/backfill CSV handler, configurable via `GITHUB_DATASET_URLS` if intentionally re-enabled. | `goals`, `shots`, `corners`, `yellowCards`, `redCards`, `goalsConceded`, `cleanSheet`, `avgCornersPerGame`, `avgCardsPerGame` |

## Audit notes

- **`xgPerShot` uses total shots.** SportScore, FBref, and Highlightly derive it only from `xg / shots` when both are present and the shot count is positive. They do not substitute shots on target as the denominator. Other sources that derive the ratio use their own total-shot counts.
- **StatsBomb possession is intentionally omitted.** Its event normalizer has reliable pass counts and pass accuracy, but pass share is not measured possession. It no longer reports a pass-share proxy as `possession`.
- **Scope gates are no-network checks.** StatsBomb, Understat, OpenLigaDB, and worldcup2026 reject unsupported leagues/states before fetching. These gates prevent an unrelated or upcoming fixture from triggering a source that cannot supply its event statistics.
- **TheSportsDB match-state safeguard:** the last-results average is an acceptable pre-match fallback, not a substitute for live or settled event stats. Tests cover both explicit `in` and `post` states.
- **Availability is not freshness.** A source's `available()` gate checks configuration and match scope, not whether the provider currently has a particular match. A completed fixture can pass the gate and still return no data.
- **Fallback and provenance:** non-null fields are merged first-wins in priority order. `metadata.sources` and per-field provenance identify the sources that actually contributed; unsupported/missing fields remain null rather than being synthesized by the aggregator. A partial cache is re-walked when an eligible registered handler declares a capability that is still missing.

## Disabled sources and re-enable criteria

### FBref

FBref remains disabled based on a prior deployed-egress report of HTTP 403 responses despite browser-like request headers. The handler contains 403-specific fail-soft handling and throttles itself to one request per second. Re-enable only after retesting the production egress path and confirming the operational cost is acceptable. The current audit verified the handler's throttle and 403 handling in code/tests; it did not independently reproduce a live production 403.

### GitHubDatasets

The configured default is `https://raw.githubusercontent.com/schochastics/football-data/main/data/matches.csv`. On 2026-12-05, the repository's GitHub Contents API showed that the repository exists, its default branch is `master`, and `data/` contains dataset subdirectories rather than that `matches.csv` file. The configured default therefore points to a missing path. In addition, the handler enforces a minimum 20-second request timeout and parses large historical CSVs. Keep it disabled until a current valid dataset URL, size, and time budget have been verified.

## Environment configuration for enabled keyed sources

- `API-Football`: `API_FOOTBALL_KEY` or `FOOTBALL_API_KEY`
- `OpenFootAPI`: `OPENFOOT_API_KEY`
- `datafc`: `DATAFCC_ENDPOINT`
- `Highlightly`: `HIGHLIGHTLY_KEY`
- `TheSportsDB`: `THESPORTSDB_KEY` lifts the rate-limited public test-key fallback
