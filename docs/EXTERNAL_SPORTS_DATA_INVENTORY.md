# External sports data inventory

**Audit date:** 2026-12-12
**Scope:** football match discovery, canonical match statistics, real xG, market odds, standings, historical results, team ratings, and cached profiles.

This inventory describes repository wiring and its gates, not guaranteed provider coverage. A registered handler may be disabled by missing credentials, a league/state/identifier gate, cooldown, network egress, or missing fixture data. For the normalized field matrix and precedence, see [`SOURCE_COVERAGE_MATRIX.md`](./SOURCE_COVERAGE_MATRIX.md). For required egress hosts, see [`NETWORK_ALLOWLIST.md`](./NETWORK_ALLOWLIST.md).

## Oracle-wide source registry

`GET /api/stats/sources` exposes the central inventory and canonical multi-feed handler registry. Every audited inventory ID has a handler entry in `src/lib/data/sources/canonical.ts`; the 14 active native match-stat handlers delegate to `src/lib/data/sources/index.ts`, while other feed roles use a per-source normalized JSON endpoint when configured (`ORACLE_SOURCE_<ID>_URL`, optional `ORACLE_SOURCE_<ID>_TOKEN`). Handler registration is not proof of a live provider connection: no request is made for an unconfigured endpoint, and those entries are not counted as successful provider attempts. The canonical `TeamStats` registry remains a typed subset, so odds, fixtures, standings, Elo, scouting, and datasets are not coerced into match-stat fields.

- `canonical-handler`: a direct `SourceHandler` is in `src/lib/data/sources/index.ts` and participates in the shared stats path, subject to its scope/configuration gates.
- `conditional-canonical-adapter`: a shared Oracle stats adapter is created only when its endpoint is configured (currently Python `soccerdata` and `qiuxiaoce` bypasses).
- `adjacent-integration`: an existing feed serves another role such as fixtures, standings, odds, historical results, or Elo; this does not mean it is a canonical `TeamStats` handler.
- `optional-module-unwired`: a module exists, but no production caller was found in this checkout.
- `catalog-only`: no direct provider integration was found; the canonical handler can use a normalized operator sidecar but remains unconfigured until its endpoint is set.
- `out-of-domain`: not a football source (OpenF1); its handler returns not-applicable and never attempts a football feed.

For sources using the normalized sidecar adapter, configure `ORACLE_SOURCE_<ID>_URL` and optionally `ORACLE_SOURCE_<ID>_TOKEN` (uppercase ID with punctuation replaced by underscores). The authenticated `POST /api/stats/sources/{sourceId}` body is `{ "feed": "<registered-feed>", "match": { ... }, "query": { ... } }`; the sidecar receives that envelope and must respond with `{ "source_id": "<id>", "feed": "<same-feed>", "data": ... }`. Calls are HTTPS-only and capped at three seconds. An unset endpoint is not contacted and returns `not-configured`.

To let a normalized sidecar contribute to the shared canonical match-stat pipeline, also set `ORACLE_SOURCE_<ID>_METRICS` to a comma-separated list of metrics it actually supports (for example `team_xG,team_xGA`). The sidecar's `data` must then be `{ "kind": "observations", "observations": [...], "field_failures": { ... } }` using the strict canonical observation contract. Only declared metrics are scheduled; odds, fixtures, standings, and other feed payloads remain typed separately and never enter `TeamStats`.

The native match-stat registry contains 14 handlers, including the ESPN summary-boxscore fallback. FBref's stats normalizer is retained but unregistered; TheSportsDB canonical stats are disabled. The broader canonical multi-feed registry contains one handler entry for every audited source. `POST /api/stats/sources/{sourceId}` dispatches an authenticated feed request to that handler. Native match-stat handlers use their direct normalizers; other sources use an operator-managed normalized JSON sidecar when configured. This registry is not the same list as the separate multi-mode fetchers in `src/lib/engine/oracle.ts`.

## Fixture and team context

| Source | Role in the engine | Availability / limitations |
|---|---|---|
| ESPN | Fixture discovery, event IDs, team/league metadata, recent form, head-to-head, lineups, profiles and boxscores; now also a canonical match-stat fallback for its own native event IDs. | Public feed; no API key. Canonical handler accepts ESPN-native IDs and refuses non-ESPN IDs. Pre-match form supplies rolling goals for/against from completed last-five rows available before the forecast cutoff; it does not invent xG or corners. |
| TheSportsDB | Separate fixture/catalogue fallbacks, team-ID/profile context and team crests. | Adjacent integration only; not registered for canonical match stats. `www.thesportsdb.com` REST calls and the `r2.thesportsdb.com` crest CDN remain in use by those consumers. |
| OpenFootball | Fixture and historical schedule/result fallback. | Used by fixture/history loaders; not a general canonical match-stat normalizer. |
| Team profile mesh | Cached team-level distributions for secondary rates (shots, corners, cards, fouls, possession, passes, etc.). | Optional database-backed profile cache. Provider lineage is carried with profiles; unavailable profiles do not become synthetic observations. |

## Registered canonical match-stat sources

These handlers feed the shared priority-ordered canonical stats service used across prediction and settlement. Fields merge first-wins by team and statistic; field-level sources remain attached. Missing values remain null, while an observed `0` is preserved. For per-match lifecycle, source attempt state, and the full capability matrix, see `GET /api/stats/{leagueSlug}/{eventId}` and [`SOURCE_COVERAGE_MATRIX.md`](./SOURCE_COVERAGE_MATRIX.md).

| Priority | Source | Enablement and pre-match scope |
|---:|---|---|
| 1 | SportScore | General football source; no key. Fixture identity and provider coverage can still prevent a response. |
| 2 | API-Football | `RAPIDAPI_KEY` (preferred; `API_FOOTBALL_KEY` / `FOOTBALL_API_KEY` remain aliases). A free RapidAPI plan is available. Upcoming fixtures use historical team statistics; live/finished fixtures prefer match statistics. The odds endpoint is not part of the approved odds path. |
| 3 | Bzzoiro | `BZOOIRO_KEY`; the canonical handler contributes event xG/xGA for completed fixtures and pre-match rolling xG/xGA from up to five completed events available before the forecast cutoff. Existing VA, V4, and First-5 paths remain wired separately. |
| 4 | ESPN | Public summary endpoint; only numeric ESPN IDs or `espn:{id}` are accepted. Completed fixtures use boxscores. Future pre-match fixtures use completed last-five goals for/against strictly before the forecast cutoff, with per-field sample counts and `rolling_average` basis. |
| 5 | StatsBomb | Open-data match archive; only completed matches in supported top-five domestic leagues. |
| 6 | datafc | Operator-owned JSON sidecar; configured with `DATAFCC_ENDPOINT`. The repository does not import the Python package or verify a third-party package API. |
| 7 | worldcup2026 | Completed matches in the supported FIFA World Cup slugs only. |
| 8 | Understat | Completed Big-Five league matches provide match-event xG/shots. Upcoming mapped Big-Five fixtures use only season-to-date xG/goals from completed Understat league-page rows strictly before kickoff; the target fixture and future results are excluded. |
| 9 | OpenLigaDB | Completed fixtures in mapped German leagues; score-focused fields. |
| 10 | Highlightly | `HIGHLIGHTLY_KEY`; `soccer.highlightly.net` with `x-rapidapi-key`. Match lookup uses date + ordered team names, then its returned numeric match ID for `/statistics/{matchId}`; explicit pre-match fixtures are skipped. |
| 11 | StrikerAPI | `STRIKER_API_KEY` (local adapter aliases: `STRIKERAPI_API_KEY`, `STRIKERAPI_KEY`, `STRIKER_API_TOKEN`; provider-side alias naming is unverified); `mcp.strikerapi.com` with `x-api-key`. Post-match uses the provider-native `/get_game`; pre-match xG/xGA are means from completed same-season team fixtures strictly before kickoff, with `average` basis and per-field sample counts. Odds are ignored; history lookups consume provider credits. |
| 12 | PitchAPI | `PITCH_API_KEY`; `api.pitchapi.dev` with `X-API-KEY`. Pre-match goals scored/conceded come from completed same-season scorelines; xG/xGA and corners per game come from completed current-season stats strictly before verified target kickoff. Aggregates carry `season_average` basis and per-field sample counts; corners map to `avgCornersPerGame` (`corners_per_game`). Its bounded pre-match history adapter may use 10,000 ms aggregate time, with every HTTP request capped at 3,000 ms. Match stats use the provider-native ID, and only explicit full-match periods are normalized. Plan window and endpoint entitlements apply. |
| 13 | GitHubDatasets | Active historical fallback through the GitHub Contents API for published Big-Five seasons (2014-15 through 2024-25); post-match only. Current/upcoming fixtures and unsupported seasons are skipped without a request. Optional `GITHUB_DATASET_URLS` can override with operator-provided historical CSVs. |
| 14 | Football-Data.org | `FOOTBALL_DATA_KEY`; free-tier finished-match goals, goals-conceded, and clean-sheet fields, plus separate standings/context consumers. It does not supply xG, xGA, or shots. |

The priority-ordered canonical handler set contains all 14 sources above. `soccerdata` and `qiuxiaoce` are separate optional Oracle adapters and appear in the catalog when configured; they are not `SOURCE_HANDLERS` entries. Scope gates determine which feeds are eligible for each fixture.

StrikerAPI, ESPN pre-match form, Bzzoiro pre-match rolling xG, and PitchAPI are registered direct stats providers, but only mocked contract tests have been run: no API key, account entitlement, live response, fixture coverage, or production data rights were verified. Pre-match xG/xGA means carry source-specific basis and per-field sample counts (StrikerAPI: `average`; PitchAPI: `season_average`) and are not represented as target-match observations. PitchAPI's pre-match score and corners-per-game aggregates also use `season_average`. Their pre-match history adapters may each use up to 10,000 ms in aggregate; each HTTP request stays capped at 3,000 ms. Their capability lists describe fields the normalizers can parse, not guaranteed coverage. StrikerAPI's odds payload is intentionally not consumed; both providers remain stats-only here. Confirm the applicable provider terms before redistributing provider-derived data.

## Other integrated and optional feeds

These sources have distinct consumers and are listed in the Oracle catalog with their feed role. Odds, standings, fixtures, Elo, and historical data are not coerced into match-stat fields merely to make them appear in `TeamStats`.

| Source | Current role | Configuration / limitation |
|---|---|---|
| Football-Data.org | Standings and selected results/context; canonical finished-match goals are separately normalized by the handler above. | `FOOTBALL_DATA_KEY`; not an xG/shots source. |
| football-data.co.uk | Existing local historical archive and explicitly invoked research/backtest tools only. | No production fixture, settlement, current-season history, or live-odds request. Terms restrict use to personal betting/academic research and automated downloads to no more than twice weekly; no commercial or AI-training use without separate rights. |
| `engsoccerdata` | Historical English results supplement team Elo history. | Elo remains a distinct team-strength prior, not observed match-stat evidence. |
| `schochastics/football-data` | Limited score/card historical coverage through the GitHubDatasets handler. | Not the separately listed 1.2M-match Parquet dataset. |
| The Odds API | Approved live bookmaker feed for the Value Accumulator, arbitrage, match/odds endpoints, and V4 when its market blend is enabled. | Free tier is available; `THE_ODDS_API_KEY` or legacy `ODDS_API_KEY`; supported h2h/totals quotes remain separate from canonical match stats. |
| ESPN | Public moneyline data embedded in ESPN fixture payloads; V4 final odds fallback when available. | No key; only complete embedded 1X2 prices are usable. |
| Bzzoiro Sports Data | Value Accumulator consensus-odds fallback, V4 consensus-price fallback, and xG enrichment; also registered for canonical completed-match xG/xGA. | `BZOOIRO_KEY`; a free key serves consensus odds. Consensus is kept attributed as consensus, not relabeled as a named bookmaker. Coverage/quota can depend on the account. |
| Oddsmagnet | Optional MarketWing parsing/fetch module retained for compatibility, but not called by production routes and not part of the approved live odds set. | Operator-supplied endpoint/key; no provider is contacted unless a caller is added. |
| Python `soccerdata` / `qiuxiaoce` | Optional canonical Oracle fallback adapters. | `SOCCERDATA_BYPASS_URL` / `QIUXIAOCE_BYPASS_URL`; adapters are not constructed and no endpoint is contacted when unset. |

The repository also uses ESPN and OpenFootball for fixtures/context, and Football-Data.org for standings. Those consumers are distinct from `src/lib/data/sources/index.ts` and from the multi-mode fetcher list in `src/lib/engine/oracle.ts`.

## Inventory entries not wired as direct providers

The names below are retained in `GET /api/stats/sources` with feed categories and an explicit catalog-only status rather than being treated as attempted providers: LiveScore MCP/`livescoreFootball`, FotMob Football Live API, Football Charts, American Soccer Analysis/`itscalledsoccer`, PlayerElo API, openmatchkit, OddsBench, Football Leagues API, a dedicated Football Standings API, Football Open Source API, football-video embeds, KickoffAPI, Lumify, SofaScore unofficial endpoints, SportScore MCP wrapper, TheSportsDB MCP server, OpenPlay, TPTE, the named women's/Euro 2025 StatsBomb collection, Wyscout/Pappalardo, Impect, Dynasty Scouting League, wosostats, footballcsv, SoccerTrack/FOOTPASS, FIFA World Cup master/PMSR datasets, AiCommentator, SambaGraph, the named StatsBomb HuggingFace shots dataset, World Football Database Zenodo subset, European Football Matches HuggingFace dataset, the open-football curated catalog, Ultimate Football Data Catalog, kloppy, sportsdataverse-py, StatsBombR/statsbombpy, and the reep football ID register.

Important distinctions:

- The active StatsBomb adapter is a limited completed-match open-data reader; it does not imply the other StatsBomb-named collections or tooling are connected.
- `worldcup2026` is a limited community score/basic-data feed, not the FIFA master/PMSR datasets.
- `datafc` accepts an operator-supplied sidecar response and does not directly call SofaScore.
- `src/lib/engine/sofascore.ts` uses ESPN despite its filename.
- `OpenF1` is identified in the catalog as out-of-domain, not as a football feed.

## Market odds and xG source paths

The active general market-odds allowlist is exactly **The Odds API, ESPN, and Bzzoiro**, but V8 accepts only named-book decision-time quotes and rejects feed/consensus labels. The Odds API offers a free quota-limited tier; ESPN's embedded pickcenter line is public; Bzzoiro's free-key aggregate is consensus only. API-Football also documents a free plan that includes odds endpoints, but its odds path is excluded by this explicit allowlist; its free-tier fixture/statistics integration remains. Bzzoiro per-book comparison data is not consumed. The Value Accumulator uses The Odds API bookmaker quotes and keeps Bzzoiro consensus separately attributed; consensus is never relabelled as a named bookmaker. The optional Oddsmagnet module remains unwired and outside the active feed set. MoviOdds code and configuration have been removed.

V4's market blend is disabled by default, so the route performs no odds lookup and returns its engine predictions unchanged. If enabled, the verified per-fixture order is **The Odds API → Bzzoiro consensus → ESPN**: Bzzoiro is tried when the API has no complete price even if ESPN already has a line; ESPN is used only if both earlier sources miss. Tests pin all three priority edges. Football-Data.co.uk prices are not live inputs. The V4 route uses ESPN's scoreboard, whose existing OpenFootball fallback is part of fixture discovery, and reads OpenFootball results for model history. It does not fetch a Football-Data.co.uk CSV for fixtures, settlement, or current-season model features.

First-5 goal baselines use Bzzoiro rolling team xG when available and fall back to ESPN form; corner/card baselines use attributed team-mesh profiles. The standard canonical handler also accepts Bzzoiro match-observation xG/xGA for completed fixtures and explicitly attributed pre-match rolling xG/xGA averages. First-5 odds are model-derived fair odds and remain explicitly labelled as such, never as 1xBet or another bookmaker quote.

Bzzoiro's event resolver, consensus odds adapter, xG helpers, Value Accumulator scanner, First-5 xG cache path, V4 fallback, canonical catalog registration, credential check, and network allowlist entry are active. The existing `consensus` database value and `team_xg_cache` schema remain compatible with those paths; they were not removed. The existing finished-match VA backtest path has also been restored rather than retired. Historical-price semantics should be verified separately before treating its output as point-in-time bookmaker evidence.

### Football-Data.co.uk archive decision

The official [data page](https://football-data.co.uk/data.php) and [contact/terms page](https://football-data.co.uk/contact.php) describe free data for private/personal betting or academic research, restrict commercial/AI-training use, and limit automated downloads to at most twice weekly. Public/no-key access is not a blanket commercial licence. Decision for this audit: **keep the existing checked-in archive and manifests unchanged**, attributed and checksum-verified, for local private/research backtests only; do not add or regenerate archive files here. Remove automatic `.co.uk` fixture/result pulls from production. Future manual archive downloads must remain within the source's terms and cadence; obtain separate permission before commercial use, AI training, or redistribution.

## Point-in-time rule and operational status

Runs with an explicit historical cutoff use cutoff-filtered team profiles only: current canonical providers are not fetched, and un-timestamped caller summaries, market quotes, xG, scores, and live state are excluded. Provider attempts fail soft and report reasons such as missing key, unsupported scope, empty response, cooldown, or network failure; catalog-only sources are shown as not integrated, not as exhausted network attempts. No key value is printed.

Runtime credentials belong in an ignored local environment file or deployment secret store, never in this inventory or source control. A missing key means the corresponding optional path is skipped; it does not imply the provider itself was contacted or that its coverage was tested.
