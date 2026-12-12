# Historical football stats source coverage matrix (superseded)

**Audit date:** 2026-12-05
**Status:** Historical 12-handler snapshot; superseded on 2026-12-12 by [`DATA_SOURCES.md`](./DATA_SOURCES.md), the authoritative 34-entry manifest.
**Implementation references at audit time:** `src/lib/data/sources/index.ts`, each source's `*_CAPABILITIES` declaration, and `src/lib/data/types.ts`.

This matrix records the pre-manifest capabilities and is retained for audit history only. Its source order, enabled-state claims, and provider availability are not current: StatsBomb, `worldcup2026`, and GitHubDatasets are now disabled, and most newly registered providers are deliberately fail-closed until their contracts are verified. Use [`DATA_SOURCES.md`](./DATA_SOURCES.md) for current registration, status, credential, and field-integrity rules. The older normalizers described below may still be useful for historical context; sparse provider payloads always leave missing fields null.

## Top 10 core match-stat coverage

This quick view lists the ten core match-stat categories used in the audit. Provider names are shown in runtime precedence order and mean **declared normalizer capability**, not guaranteed availability for a particular fixture. Scope, state, and key gates still apply; the first non-null value per team/field wins.

| # | Core stat | Registered capable providers (priority order) | Main coverage caveat |
|---:|---|---|---|
| 1 | Goals scored | SportScore → API-Football → StatsBomb → datafc → worldcup2026 → TheSportsDB → Understat → OpenLigaDB → Highlightly → GitHubDatasets | Understat supplies event goals after completion, but its pre-match `goals` field is a team average from completed league rows before kickoff, not the target score. StatsBomb is completed-match-only; worldcup2026 is World-Cup-only; OpenLigaDB is completed mapped German leagues; GitHubDatasets covers published historical Big-Five seasons only. |
| 2 | Expected goals (xG) | SportScore → API-Football → OpenFootAPI → StatsBomb → datafc → FBref → Understat → Highlightly | OpenFootAPI requires a Developer+ key and resolves its native fixture ID before live/post xG lookup; it is not a pre-match xG source. StatsBomb is completed-match-only; Understat supplies pre-match season-to-date xG from completed rows before kickoff plus post-match event xG; FBref xG remains match-report-only (pre-match FBref data is limited to corner/card averages). |
| 3 | Total shots | SportScore → API-Football → StatsBomb → datafc → FBref → TheSportsDB → Understat → Highlightly | StatsBomb/Understat shots require completed Big-Five match data; Understat's pre-match league history contributes xG/goals averages, not shots. FBref needs a mapped competition and match report; TheSportsDB may omit match-level stats. |
| 4 | Shots on target | SportScore → API-Football → StatsBomb → datafc → FBref → Highlightly | StatsBomb is completed-match-only; FBref needs a mapped competition and match report; datafc and Highlightly require endpoint/key configuration. |
| 5 | Corners | SportScore → API-Football → StatsBomb → datafc → FBref → TheSportsDB | FBref offers season-to-date team corner averages before kickoff; StatsBomb is completed-match-only; TheSportsDB event coverage can be sparse. |
| 6 | Cards (yellow and red) | SportScore → API-Football → StatsBomb → datafc → FBref → TheSportsDB → GitHubDatasets | FBref offers season-to-date combined card averages before kickoff; GitHubDatasets can supply historical card incidents in published seasons; missing cards remain null. |
| 7 | Fouls | SportScore → API-Football → StatsBomb → datafc → FBref → TheSportsDB | FBref requires a mapped competition and match report; StatsBomb is completed-match-only; TheSportsDB event coverage can be sparse. |
| 8 | Possession | SportScore → API-Football → datafc → FBref → Highlightly | FBref requires a mapped competition and match report; StatsBomb does not infer possession from pass share. |
| 9 | Passes | SportScore → API-Football → StatsBomb → datafc → FBref | FBref requires a mapped competition and match report; StatsBomb is completed-match-only; pass accuracy has a narrower provider set (API-Football, StatsBomb, and FBref). |
| 10 | Saves | SportScore → API-Football → StatsBomb → datafc → FBref → TheSportsDB | FBref requires a mapped competition and match report; StatsBomb is completed-match-only; TheSportsDB event coverage can be sparse. |

## Full registered source order and capabilities

At the audit date, the prior 12-source default precedence was the merge order. `priorityLevels()` could fetch sources concurrently when their declared capabilities did not overlap, but results were merged in precedence order and the first non-null value for each team/field won. The current 34-entry order and enabled/disabled gates are documented in [`DATA_SOURCES.md`](./DATA_SOURCES.md); the table below must not be used as the current registry.

| Default priority | Source / registry state | Eligible match scope and mode | Potential normalized fields |
|---:|---|---|---|
| 1 | **SportScore — enabled** | General football match feed; no state gate. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `corners`, `yellowCards`, `redCards`, `fouls`, `possession`, `passes`, `saves`, `throwIns`, `offsides`, `dribbling`, `aerialBattlesWon`, `interceptions` |
| 2 | **API-Football — enabled** | Key required; league mappings include the Big Five and UEFA Champions/Europa competitions. `pre` uses historical team statistics; `in`/`post` prefer match statistics. An explicit `post` with unavailable match stats does not substitute season averages. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `shotsOffTarget`, `blockedShots`, `corners`, `goalKicks`, `throwIns`, `freeKicks`, `penalties`, `yellowCards`, `redCards`, `fouls`, `offsides`, `possession`, `passes`, `passAccuracy`, `saves`, `goalsConceded`, `cleanSheet`, `dribbling`, `aerialBattlesWon`, `interceptions`, `tackles`, `clearances`, `avgCornersPerGame`, `avgCardsPerGame` |
| 3 | **OpenFootAPI — enabled** | Requires `OPENFOOT_API_KEY` (Developer+ for xG). For `in`/`post`, resolves a unique fixture by UTC date and ordered team names through `/v1/matches`, then calls `/v1/matches/{openfootId}/xg`; pre-match fixtures are skipped. It never treats ESPN/API-Football event IDs as OpenFoot IDs. | `xg`, `shots`, `shotsOnTarget` (counted from attributable shot rows), `xgPerShot` (only when xG and total shots are both present) |
| 4 | **StatsBomb — enabled** | Completed (`post`) matches in the supported top-five domestic leagues only; open-data event archive. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `shotsOffTarget`, `blockedShots`, `corners`, `goalKicks`, `throwIns`, `freeKicks`, `penalties`, `yellowCards`, `redCards`, `fouls`, `offsides`, `passes`, `passAccuracy`, `saves`, `goalsConceded`, `cleanSheet`, `dribbling`, `aerialBattlesWon`, `interceptions`, `tackles`, `clearances` |
| 5 | **datafc — enabled** | Inert until `DATAFCC_ENDPOINT` is configured; this is an operator-owned JSON sidecar contract, not a bundled Python integration. The sidecar receives the fixture event ID and must serialize a supported home/away or long-form stats response. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `corners`, `yellowCards`, `redCards`, `fouls`, `possession`, `passes`, `saves`, `throwIns`, `offsides`, `dribbling`, `aerialBattlesWon`, `interceptions` |
| 6 | **worldcup2026 — enabled** | Completed fixtures only; gated to the FIFA World Cup league slugs (`fifa.world`, `fifa.worldcup`). | `goals`, `goalsConceded`, `cleanSheet` |
| 7 | **FBref — enabled** | Mapped competitions only. `pre` queries only the league page for season-to-date corner/card averages; non-pre requests may resolve a Big-Five match report, then retain any available averages if the report is missing. A report provides match-level fields; the pre-match averages do not masquerade as match observations. | `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `blockedShots`, `corners`, `fouls`, `possession`, `passes`, `passAccuracy`, `tackles`, `interceptions`, `clearances`, `dribbling`, `yellowCards`, `redCards`, `saves`, `offsides`, `aerialBattlesWon`, `avgCornersPerGame`, `avgCardsPerGame` |
| 8 | **TheSportsDB — enabled** | Uses event stats when available. Pre-match and state-unknown requests may use recent-result goal averages; explicit `in`/`post` requests do not substitute those averages when event stats are missing. Uses the public test key when `THESPORTSDB_KEY` is unset (rate-limited). | `goals`, `goalsConceded`, `cleanSheet`, `shots`, `corners`, `yellowCards`, `redCards`, `fouls`, `saves` |
| 9 | **Understat — enabled** | Big-Five mapping includes `ger.1` → `Bundesliga`. For `pre`, the league page's `datesData` is aggregated into team goals/xG averages using completed rows strictly before kickoff; for `post`, match-event shots and xG remain available. No target-match or future row is used for a pre-match query. | `goals`, `xg`, `xgPerShot`, `shots` |
| 10 | **OpenLigaDB — enabled** | Completed (`post`) matches in the mapped German leagues (`ger.1`, `ger.2`, `ger.3`); score-only event mapping. | `goals`, `goalsConceded`, `cleanSheet` |
| 11 | **Highlightly — enabled** | Requires `HIGHLIGHTLY_KEY`. Skips explicit pre-match fixtures; otherwise resolves a unique native numeric ID with `/matches?date=...&homeTeamName=...&awayTeamName=...`, then reads `/statistics/{matchId}` with `x-rapidapi-key`. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `possession` |
| 12 | **GitHubDatasets — enabled** | Completed (`post`) matches in mapped Big-Five leagues for published 2014-15 through 2024-25 seasons; current/upcoming or unsupported-season fixtures are skipped without network traffic. Uses a season-specific `schochastics/football-data` Contents API JSON file; `GITHUB_DATASET_URLS` can override with historical CSVs. | Default JSON: `goals`, `yellowCards`, `redCards`, `goalsConceded`, `cleanSheet`, `avgCardsPerGame`. Configured CSV normalizer can additionally parse shots/corners when present. |

## Audit notes

- **`xgPerShot` uses total shots.** SportScore, OpenFootAPI, FBref, and Highlightly derive it only from `xg / shots` when both are present and the shot count is positive. They do not substitute shots on target as the denominator. Other sources that derive the ratio use their own total-shot counts.
- **StatsBomb possession is intentionally omitted.** Its event normalizer has reliable pass counts and pass accuracy, but pass share is not measured possession. It no longer reports a pass-share proxy as `possession`.
- **Scope gates are no-network checks.** StatsBomb and worldcup2026 reject unsupported leagues/states; Understat accepts `pre` and `post` for mapped Big-Five leagues, with its pre-match normalizer restricted to completed season rows before kickoff; OpenLigaDB remains limited to supported German competitions/states.
- **TheSportsDB match-state safeguard:** the last-results average is an acceptable pre-match fallback, not a substitute for live or settled event stats. Tests cover both explicit `in` and `post` states.
- **Availability is not freshness.** A source's `available()` gate checks configuration and match scope, not whether the provider currently has a particular match. A completed fixture can pass the gate and still return no data.
- **Provider-native identifiers and season scope:** API-Football team search includes both `league` and the fixture's `season`; candidate names are checked with strict team identity matching. OpenFootAPI and Highlightly first resolve a unique fixture from their own `/matches` catalogs and use only the returned provider-native ID for the statistics request. ESPN event IDs are never passed through as if they were provider IDs.
- **Authentication and hosts:** OpenFootAPI uses `Authorization: Bearer ...` at `openfootapi.com`; Highlightly uses `x-rapidapi-key` at `soccer.highlightly.net` for both match lookup and `/statistics/{matchId}`. Diagnostics and the network allowlist use those documented hosts.
- **datafc is a sidecar contract only:** the repository does not import or run the Python package. `DATAFCC_ENDPOINT` must point to an operator-managed JSON endpoint; package/API compatibility is not claimed by the handler.
- **Fallback and provenance:** non-null fields are merged first-wins in priority order. `metadata.sources` and per-field provenance identify the sources that actually contributed; unsupported/missing fields remain null rather than being synthesized by the aggregator. A partial cache is re-walked when an eligible registered handler declares a capability that is still missing.

## FBref operational note

FBref is registered for its mapped competitions. Pre-match requests fetch only season-to-date corner/card averages from the league page; match-report fields such as xG, shots, and possession are not inferred from those averages. Other states attempt match resolution/report data and retain any available season averages if the report is unavailable. The handler sends browser User-Agent/Referer headers, throttles to one request per second, and fails soft on HTTP 403. A persistent WAF block on server/datacenter egress is not fixable by client headers; the aggregator records the failure and continues to lower-priority sources, including Understat. Production egress must be retested separately.

## Limited sources and coverage constraints

### GitHubDatasets

The previously configured `data/matches.csv` URL was a missing path. It has been replaced with a verified, season-specific GitHub Contents API URL for the `schochastics/football-data` `goals_time2` JSON files. The handler is now registered as priority 12 and is available only for completed Big-Five matches in the published 2014-15 through 2024-25 seasons. Its default normalizer reports scores, card incidents, clean sheets, and historical card averages from matches played before the target date; it does not claim shots or corners. `GITHUB_DATASET_URLS` remains available for operator-configured historical CSV data. Upcoming/current-season matches are gated before network access, and the source uses the normal per-source timeout instead of a 20-second override.

StatsBomb remains completed-match-only. Before kickoff, FBref may contribute season-to-date corner/card rates and Understat may contribute prior-match xG/goals averages for mapped Big-Five leagues; neither source treats the upcoming fixture as a played match.

## Environment configuration for enabled keyed sources

- `API-Football`: `API_FOOTBALL_KEY` or `FOOTBALL_API_KEY`
- `OpenFootAPI`: `OPENFOOT_API_KEY`
- `datafc`: `DATAFCC_ENDPOINT`
- `Highlightly`: `HIGHLIGHTLY_KEY`
- `TheSportsDB`: `THESPORTSDB_KEY` lifts the rate-limited public test-key fallback
