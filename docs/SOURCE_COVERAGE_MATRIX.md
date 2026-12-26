# Football stats source coverage matrix

**Audit date:** 2026-12-12
**Implementation references:** `src/lib/data/sources/index.ts`, each source's `*_CAPABILITIES` declaration, and `src/lib/data/types.ts`.

This matrix records what each active native normalizer can potentially contribute, not a promise that a field is present for every fixture. Provider payloads are sparse and may omit individual stats; a missing value remains `null` and can be filled by a later eligible source. Fourteen native canonical handlers are registered; FBref and TheSportsDB stat normalizers are not in that chain. Configured sidecar handlers can add other inventory sources only when both an endpoint and explicit supported metrics are configured. Source-specific state, league, identifier, and key gates still determine which make a request for a particular fixture.

The Oracle multi-feed source-handler registry is available at `GET /api/stats/sources`; every audited inventory ID has a handler entry in `src/lib/data/sources/canonical.ts`. Fourteen native match-stat handlers are backed by direct `SourceHandler` normalizers. Other feed roles have typed handlers that require a normalized per-source sidecar endpoint before they attempt requests; registration alone is not provider availability. Odds, fixtures, standings, historical data, ratings, scouting, and dataset tooling remain distinct from `TeamStats`. This registry is separate from the multi-mode fetcher list in `src/lib/engine/oracle.ts`.

## Top 10 core match-stat coverage

Provider names are shown in runtime precedence order and mean **declared normalizer capability**, not guaranteed availability for a particular fixture. Scope, state, identifier, and key gates still apply; the first non-null value per team/field wins.

| # | Core stat | Registered capable providers (priority order) | Main coverage caveat |
|---:|---|---|---|
| 1 | Goals scored | SportScore → API-Football → ESPN → StatsBomb → datafc → worldcup2026 → Understat → OpenLigaDB → Highlightly → StrikerAPI → PitchAPI → GitHubDatasets → Football-Data.org | ESPN supplies completed-match scores and pre-match last-five rolling goal averages; Understat's pre-match `goals` is a team average from completed rows before kickoff. PitchAPI's pre-match goals scored/conceded are season averages from completed same-season scorelines strictly before kickoff. StatsBomb is completed-match-only; worldcup2026 is World-Cup-only; OpenLigaDB is completed mapped German leagues; GitHubDatasets covers published historical Big-Five seasons only; Football-Data.org supplies finished-match goals only. |
| 2 | Expected goals (xG) | SportScore → API-Football → Bzzoiro → StatsBomb → datafc → Understat → Highlightly → StrikerAPI → PitchAPI | Bzzoiro supplies completed-match xG and pre-match rolling averages from finished events available before the cutoff. StatsBomb is completed-match-only; Understat supplies pre-match season-to-date xG from completed rows before kickoff plus post-match event xG. StrikerAPI pre-match xG/xGA use completed prior same-season fixtures and retain `average` basis; PitchAPI's pre-match xG/xGA use the same point-in-time filter and retain `season_average` basis. Both report per-field usable sample counts; provider behavior remains unverified. |
| 3 | Total shots | SportScore → API-Football → ESPN → StatsBomb → datafc → Understat → Highlightly → StrikerAPI → PitchAPI | ESPN requires an ESPN-native event ID. StatsBomb/Understat shots require completed Big-Five match data; Understat's pre-match league history contributes xG/goals averages, not shots. |
| 4 | Shots on target | SportScore → API-Football → ESPN → StatsBomb → datafc → Highlightly → StrikerAPI → PitchAPI | ESPN requires an ESPN-native event ID. StatsBomb is completed-match-only; datafc and Highlightly require endpoint/key configuration. |
| 5 | Corners | SportScore → API-Football → ESPN → StatsBomb → datafc → StrikerAPI → PitchAPI | ESPN requires an ESPN-native event ID; StatsBomb is completed-match-only. PitchAPI's pre-match history supplies a `season_average` corners-per-game value, not a raw target-match corner count. |
| 6 | Cards (yellow and red) | SportScore → API-Football → ESPN → StatsBomb → datafc → StrikerAPI → PitchAPI → GitHubDatasets | ESPN requires an ESPN-native event ID; GitHubDatasets can supply historical card incidents in published seasons; missing cards remain null. |
| 7 | Fouls | SportScore → API-Football → ESPN → StatsBomb → datafc → StrikerAPI → PitchAPI | ESPN requires an ESPN-native event ID; StatsBomb is completed-match-only. |
| 8 | Possession | SportScore → API-Football → ESPN → datafc → Highlightly → StrikerAPI → PitchAPI | ESPN requires an ESPN-native event ID; StatsBomb does not infer possession from pass share. |
| 9 | Passes | SportScore → API-Football → ESPN → StatsBomb → datafc → StrikerAPI → PitchAPI | ESPN requires an ESPN-native event ID; StatsBomb is completed-match-only; pass accuracy has a narrower provider set (API-Football, ESPN, StatsBomb, StrikerAPI, and PitchAPI). |
| 10 | Saves | SportScore → API-Football → ESPN → StatsBomb → datafc → StrikerAPI → PitchAPI | ESPN requires an ESPN-native event ID; StatsBomb is completed-match-only. |

## Full registered source order and capabilities

The production canonical stats service schedules registered providers in bounded waves, then selects validated observations in resolved priority order; the first eligible value for each team/field wins. A historical priority override reorders the chain, and any registered sources it omits are appended. The legacy `StatsAggregator` is deprecated and retains a separate priority implementation. The active handler list has 14 entries; FBref and TheSportsDB are intentionally unregistered from canonical match-stat fetching. Scope and configuration gates prevent unsupported requests.

| Default priority | Source / registry state | Eligible match scope and mode | Potential normalized fields |
|---:|---|---|---|
| 1 | **SportScore — enabled** | General football match feed; no state gate. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `corners`, `yellowCards`, `redCards`, `fouls`, `possession`, `passes`, `saves`, `throwIns`, `offsides`, `dribbling`, `aerialBattlesWon`, `interceptions` |
| 2 | **API-Football — enabled** | Key required; the free RapidAPI plan is available. League mappings include the Big Five and UEFA Champions/Europa competitions. `pre` uses historical team statistics; `in`/`post` prefer match statistics. An explicit `post` with unavailable match stats does not substitute season averages. Odds are not consumed by the approved odds path. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `shotsOffTarget`, `blockedShots`, `corners`, `goalKicks`, `throwIns`, `freeKicks`, `penalties`, `yellowCards`, `redCards`, `fouls`, `offsides`, `possession`, `passes`, `passAccuracy`, `saves`, `goalsConceded`, `cleanSheet`, `dribbling`, `aerialBattlesWon`, `interceptions`, `tackles`, `clearances`, `avgCornersPerGame`, `avgCardsPerGame` |
| 3 | **Bzzoiro — enabled** | Requires `BZOOIRO_KEY`; completed fixtures record event xG/xGA. Future fixtures resolve an exact upcoming event, then average at most five finished events strictly before the forecast cutoff. Rolling values retain `rolling_average` basis and per-field sample sizes. | `xg`, `xga` |
| 4 | **ESPN — enabled** | ESPN-native numeric or `espn:{id}` event IDs only; never reuses another provider's event ID. Completed fixtures use summary boxscores. Future fixtures use up to five completed last-five games strictly before the forecast cutoff, with rolling goal for/against averages and sample sizes; no xG/corners are invented. | `goals`, `goalsConceded`, `cleanSheet`, `shots`, `shotsOnTarget`, `shotsOffTarget`, `blockedShots`, `corners`, `yellowCards`, `redCards`, `fouls`, `offsides`, `possession`, `passes`, `passAccuracy`, `saves`, `tackles`, `clearances`, `interceptions` |
| 5 | **StatsBomb — enabled** | Completed (`post`) matches in the supported top-five domestic leagues only; open-data event archive. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `shotsOffTarget`, `blockedShots`, `corners`, `goalKicks`, `throwIns`, `freeKicks`, `penalties`, `yellowCards`, `redCards`, `fouls`, `offsides`, `passes`, `passAccuracy`, `saves`, `goalsConceded`, `cleanSheet`, `dribbling`, `aerialBattlesWon`, `interceptions`, `tackles`, `clearances` |
| 6 | **datafc — enabled** | Inert until `DATAFCC_ENDPOINT` is configured; this is an operator-owned JSON sidecar contract, not a bundled Python integration. The sidecar receives the fixture event ID and must serialize a supported home/away or long-form stats response. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `corners`, `yellowCards`, `redCards`, `fouls`, `possession`, `passes`, `saves`, `throwIns`, `offsides`, `dribbling`, `aerialBattlesWon`, `interceptions` |
| 7 | **worldcup2026 — enabled** | Completed fixtures only; gated to the FIFA World Cup league slugs (`fifa.world`, `fifa.worldcup`). | `goals`, `goalsConceded`, `cleanSheet` |
| 8 | **Understat — enabled** | Big-Five mapping includes `ger.1` → `Bundesliga`. For `pre`, the league page's `datesData` is aggregated into team goals/xG/xGA averages using completed rows strictly before kickoff; for `post`, match-event shots and xG/xGA remain available. No target-match or future row is used for a pre-match query. | `goals`, `xg`, `xga`, `xgPerShot`, `shots` |
| 9 | **OpenLigaDB — enabled** | Completed (`post`) matches in the mapped German leagues (`ger.1`, `ger.2`, `ger.3`); score-only event mapping. | `goals`, `goalsConceded`, `cleanSheet` |
| 10 | **Highlightly — enabled** | Requires `HIGHLIGHTLY_KEY`. Skips explicit pre-match fixtures; otherwise resolves a unique native numeric ID with `/matches?date=...&homeTeamName=...&awayTeamName=...`, then reads `/statistics/{matchId}` with `x-rapidapi-key`. | `goals`, `xg`, `xgPerShot`, `shots`, `shotsOnTarget`, `possession` |
| 11 | **StrikerAPI — enabled** | Requires `STRIKER_API_KEY` (also accepts `STRIKERAPI_API_KEY`, `STRIKERAPI_KEY`, or `STRIKER_API_TOKEN`); resolves the target from provider date/league fixtures. Post-match uses `/get_game`; pre-match xG/xGA use completed same-season fixtures strictly before kickoff, with `average` basis and per-field usable sample counts. Its pre-match history adapter may use up to 10,000 ms in aggregate; each HTTP request remains capped at 3,000 ms (post-match retains the standard 3,000 ms aggregate cap). Odds are ignored; provider response shapes and live behavior are unverified. | `goals`, `goalsConceded`, `cleanSheet`, `xg`, `xga`, `xgPerShot`, `shots`, `shotsOnTarget`, `blockedShots`, `corners`, `yellowCards`, `redCards`, `fouls`, `offsides`, `possession`, `passes`, `passAccuracy`, `saves`, `tackles`, `interceptions`, `clearances` |
| 12 | **PitchAPI — enabled** | Requires `PITCH_API_KEY`; verifies the target fixture kickoff and season, then averages goals scored/conceded from completed same-season scorelines and xG/xGA/corners from completed same-season stats strictly before kickoff. Each field carries `season_average` basis and its usable sample count; corners populate `avgCornersPerGame` (`corners_per_game`), not raw target-match corners. Its bounded history fan-out has up to a 10,000 ms aggregate adapter budget; each HTTP request remains capped at 3,000 ms. Match stats use the provider-native ID and only a recognized full-match period; live provider behavior is unverified. | `goals`, `goalsConceded`, `avgCornersPerGame`, `cleanSheet`, `xg`, `xga`, `xgPerShot`, `shots`, `shotsOnTarget`, `shotsOffTarget`, `blockedShots`, `corners`, `goalKicks`, `throwIns`, `freeKicks`, `penalties`, `yellowCards`, `redCards`, `fouls`, `offsides`, `possession`, `passes`, `passAccuracy`, `saves`, `dribbling`, `aerialBattlesWon`, `interceptions`, `tackles`, `clearances` |
| 13 | **GitHubDatasets — enabled** | Completed (`post`) matches in mapped Big-Five leagues for published 2014-15 through 2024-25 seasons; current/upcoming or unsupported-season fixtures are skipped without network traffic. Uses a season-specific `schochastics/football-data` Contents API JSON file; `GITHUB_DATASET_URLS` can override with historical CSVs. | Default JSON: `goals`, `yellowCards`, `redCards`, `goalsConceded`, `cleanSheet`, `avgCardsPerGame`. Configured CSV normalizer can additionally parse shots/corners when present. |
| 14 | **Football-Data.org — enabled** | Requires `FOOTBALL_DATA_KEY`; completed mapped fixtures only, with request sharing and free-tier rate-limit protection. This is football-data.org, a separate API, not the restricted football-data.co.uk CSV archive. | `goals`, `goalsConceded`, `cleanSheet` |

## Audit notes

- **`xgPerShot` uses total shots.** API-Football, SportScore, StatsBomb, Understat, Highlightly, StrikerAPI, and PitchAPI derive it only from `xg / shots` when both are present and the shot count is positive. They do not substitute shots on target as the denominator. FBref's equivalent parser is retained but not registered in the canonical chain.
- **ESPN identity and causal rules:** the handler uses only numeric ESPN event IDs (optionally prefixed `espn:`), never another provider's ID. Completed scores preserve reported zeroes; pre-match form requires completed rows, valid team orientation, dates strictly before the forecast cutoff, and latest-five selection. Undated or scheduled rows are excluded.
- **StatsBomb possession is intentionally omitted.** Its event normalizer has reliable pass counts and pass accuracy, but pass share is not measured possession. It no longer reports a pass-share proxy as `possession`.
- **Scope gates are no-network checks.** ESPN requires an ESPN-native event ID; StatsBomb and worldcup2026 reject unsupported leagues/states; Understat accepts `pre` and `post` for mapped Big-Five leagues, with its pre-match normalizer restricted to completed season rows before kickoff; OpenLigaDB remains limited to supported German competitions/states.
- **Deregistered stats normalizers:** FBref and TheSportsDB remain in source files for reference/tests but are absent from the canonical match-stat registry and its diagnostics. TheSportsDB's independent fixture, team-profile, and crest consumers remain active.
- **Availability is not freshness.** A source's `available()` gate checks configuration, identifier, and match scope, not whether the provider currently has a particular match. A completed fixture can pass the gate and still return no data.
- **StrikerAPI/ESPN/Bzzoiro/PitchAPI verification status:** handlers and historical averaging paths are covered by mocked contract tests only. No live account key, plan entitlement, match response, fixture coverage, or production data rights were verified. Their pre-match xG/xGA means use completed prior same-season fixtures and include per-field usable sample sizes; StrikerAPI retains `average` basis, while PitchAPI uses `season_average` for its xG/xGA, score, and corners-per-game aggregates. Both pre-match history adapters may use 10,000 ms aggregate timeouts; each individual HTTP request remains capped at 3,000 ms. Capability lists are parser mappings, not guaranteed provider coverage. Review applicable data-use rights before redistributing provider data.
- **Deep-evidence gate:** betting qualification still requires at least two of xG/xGA/total shots for each team and at least four source-backed slots overall. Each slot needs exact field-level provider attribution and a finite nonnegative value. Explicit supported measurement bases are accepted, absent basis remains legacy-compatible, and unknown basis is rejected; averages do not bypass the threshold.
- **Provider-native identifiers and season scope:** API-Football team search includes both `league` and the fixture's `season`; candidate names are checked with strict team identity matching. ESPN accepts only its numeric/native ID form; Highlightly, StrikerAPI, and PitchAPI resolve a unique fixture from their own date/catalog endpoints and use only the returned provider-native ID for the statistics request.
- **Authentication and hosts:** API-Football uses the free-tier RapidAPI key/header when configured; Highlightly uses `x-rapidapi-key` at `soccer.highlightly.net`; StrikerAPI uses `x-api-key` at `mcp.strikerapi.com` and accepts `STRIKER_API_KEY` plus the adapter's local aliases (`STRIKERAPI_API_KEY`, `STRIKERAPI_KEY`, `STRIKER_API_TOKEN`); those alias names have not been independently verified against provider documentation. PitchAPI uses `X-API-KEY` at `api.pitchapi.dev`. Their keys are opt-in, and diagnostics/network allowlist entries use the provider hosts.
- **OpenFootAPI xG/shot-map path removed:** the deleted handler used OpenFootAPI's Developer+ xG/shot-map endpoint. It did not implement the provider's separate free fixture/score/standings services; none of those services is wired here. No OpenFootAPI requests or key are required by the current code.
- **datafc is a sidecar contract only:** the repository does not import or run the Python package. `DATAFCC_ENDPOINT` must point to an operator-managed JSON endpoint; package/API compatibility is not claimed by the handler.
- **Fallback and provenance:** non-null fields are merged first-wins in priority order. `metadata.sources` and per-field provenance identify the sources that actually contributed; unsupported/missing fields remain null rather than being synthesized by the aggregator. A partial cache is re-walked when an eligible registered handler declares a capability that is still missing. Catalog-only entries are not included in the fetch attempt trace.

## Deregistered canonical-stat providers

FBref's parser and TheSportsDB's legacy stats normalizer are not included in the 14-source canonical match-stat registry or its per-source diagnostics. TheSportsDB remains an adjacent integration for separate fixture/catalogue, team-profile, and crest consumers. Its fixture/profile/crest behavior is not established by canonical stats health diagnostics; see [`NETWORK_ALLOWLIST.md`](./NETWORK_ALLOWLIST.md) for the retained hosts and diagnostic limits.

## Limited sources and coverage constraints

### GitHubDatasets

The previously configured `data/matches.csv` URL was a missing path. It has been replaced with a verified, season-specific GitHub Contents API URL for the `schochastics/football-data` `goals_time2` JSON files. The handler is now registered as priority 13 and is available only for completed Big-Five matches in the published 2014-15 through 2024-25 seasons. Its default normalizer reports scores, card incidents, clean sheets, and historical card averages from matches played before the target date; it does not claim shots or corners. `GITHUB_DATASET_URLS` remains available for operator-configured historical CSV data. Upcoming/current-season matches are gated before network access, and the source uses the normal per-source timeout instead of a 20-second override.

StatsBomb remains completed-match-only. Before kickoff, Understat may contribute prior-match xG/goals averages for mapped Big-Five leagues; StrikerAPI and PitchAPI may contribute xG/xGA means from completed prior same-season matches strictly before kickoff, with source-specific average-basis and per-field sample-size provenance. PitchAPI also contributes season-average goals scored/conceded and corners per game. ESPN pre-match form supplies rolling goals, and Bzzoiro supplies rolling xG/xGA from completed events before the forecast cutoff. Provider responses for all four remain unverified live.

## Environment configuration for enabled keyed sources

- `API-Football`: `RAPIDAPI_KEY` (preferred) or legacy `API_FOOTBALL_KEY` / `FOOTBALL_API_KEY`
- `datafc`: `DATAFCC_ENDPOINT`
- `Highlightly`: `HIGHLIGHTLY_KEY`
- `StrikerAPI`: `STRIKER_API_KEY` (or `STRIKERAPI_API_KEY`, `STRIKERAPI_KEY`, `STRIKER_API_TOKEN`)
- `PitchAPI`: `PITCH_API_KEY`
- TheSportsDB's separate fixture/profile/crest consumers: optional `THESPORTSDB_KEY` replaces the rate-limited public test-key fallback; it does not enable canonical stats fetching.

## Phase 2 settlement coverage

Fix C closes the loop between this matrix and the settlement kernel.

- **Contract test:** `src/lib/data/sourceCoverageMatrix.test.ts` fails CI when
  this doc and the code drift apart — every keyed provider is registered with
  non-empty capabilities, every environment key its handler reads is documented
  here, every registered source is named here, and (cross-phase contract with
  the Market Registry) **every stat a registry entry declares in
  `requiredStats` has at least one registered capable provider**. Stats settled
  from the event timeline (`goalEvents`, `halfGoals`) are the only exempt
  inputs.
- **Event-feed settlement** (`src/lib/settlement/eventFeed.ts`): half-splits,
  consecutive-goal orders and first-5-minute windows settle from the ESPN
  timeline with full granularity — goal minutes are folded (45+2′ → 47′) for
  ordering while the halftime split counts base minutes (≤45′), a feed is
  discarded entirely unless its goal count equals the trusted final score, and
  team attribution fails safe to the legacy pending/void path.
- **Player props are excluded from lockable picks** — no registered source
  normalizes player-level fields, so they are rejected explicitly instead of
  settling as silent no-data VOIDs. See `docs/PLAYER_PROPS_DECISION.md`.
- **Per-pick provenance (`settledBy`)** stamps every resolved pick with the
  source that decided it — provider name via field-level attribution,
  `espn-timeline` for feed-derived legs, `score`/result feed for score legs,
  `void:no-data` for data-unavailability voids, `multi-source` when providers
  disagree. Aggregated at `GET /api/coverage` (page: `/coverage`), with
  migration `0018_settled_by_provenance` adding the
  `performance_log.settled_by_breakdown` rollup column.
