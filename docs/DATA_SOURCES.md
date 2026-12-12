# Canonical Data Source Manifest — 34 Entries

**Manifest count:** 12 existing handlers + 22 additions = **34 registered `SourceHandler` entries**. This is a registry count, not a claim that 34 live APIs were verified or that 34 providers are currently callable. ESPN remains a separate fixture/summary feed and is not a `SourceHandler` in this count.

The registry order and the legacy aggregator priority contain the same 34 canonical names. Three historical-only existing handlers (StatsBomb, `worldcup2026`, GitHubDatasets) remain registered to preserve the exact manifest count, but their registry wrappers return `available() === false`. The source modules with unverified paths, identities, payload schemas, or unsupported data domains are fail-closed: they advertise no canonical fields, make no HTTP request, and cannot provide synthetic values. A key alone does not enable them.

Current source statuses from the code are: **5 Active**, **5 Needs-Key/Endpoint**, and **24 Disabled**. Provider availability remains fixture-, state-, credential-, and network-dependent.

## All 34 entries

| # | Name | Status | Provides / intended role | Rate limit | Notes |
|---:|---|---|---|---|---|
| 1 | FotMob | Disabled | Intended xG, shots, SOT | Unknown | The manifest gives a base host but no verified match resource, identity lookup, or response schema. No request is made. |
| 2 | TheSportsDB | Active | Event goals and sparse match statistics; pre-match recent-goal averages | 30 requests/minute (repository Constitution) | Uses the public test key when no `THESPORTSDB_KEY` is configured; coverage is sparse and fixture identity is checked. |
| 3 | Bzzoiro | Needs-Key | Finished-match xG as reported by the provider | Provider limit not verified | New canonical adapter requires `BZOOIRO_KEY`, resolves the event by ordered teams/date, and reads `/events/{id}/stats/`. It reads `actual` first and accepts Bzzoiro's own `estimated` value only when `actual` is null; it does not calculate an xG estimate. Pre-match sampled xG remains in the separate engine enrichment path. |
| 4 | SofaScoreExtra | Disabled | Intended event xG | Unknown | The listed `/api/v1/event/{id}/xg` path does not establish that an ESPN event ID is SofaScore-native; response shape is unverified. No request is made. |
| 5 | SportScore | Active | Match goals, xG, shots, SOT, corners, cards, fouls, possession, and other recognized fields | Provider limit not verified | Existing widget lookup remains primary. On a slug miss it tries the requested `sportscore.io/api/v1/matches/{eventId}` endpoint; non-namespaced IDs are accepted only when returned home/away names match the fixture. |
| 6 | FootballStandings | Disabled | Intended ESPN standings | ESPN limit not verified | ESPN is an adjacent fixture/summary feed; standings do not directly satisfy the canonical per-team match-stat contract. No separate endpoint/normalizer is enabled. |
| 7 | ClubElo | Disabled | Intended team Elo strength | Unknown | The listed team-rating endpoint cannot be mapped to goals/xG without inventing a conversion. The canonical `TeamStats` model has no Elo field. |
| 8 | Open-Meteo | Disabled | Intended forecast/weather context | Public service limit not verified here | The URL is listed, but `MatchStatsQuery` has no venue coordinates and weather is not a canonical match-stat field. |
| 9 | ASA Public | Disabled | Intended US soccer analytics | Unknown | The manifest-provided host lacks a verified resource path and response contract. |
| 10 | MoviOdds | Disabled (stats registry) | Bookmaker odds, separate Market Wing path | Provider limit not verified | Odds are not canonical match statistics. Existing Market Wing code requires an operator-configured endpoint; the manifest host is not used by this source scaffold. |
| 11 | Oddsmagnet | Disabled (stats registry) | Bookmaker odds / splits, separate Market Wing path | Provider limit not verified | Odds are not canonical match statistics. Existing Market Wing code requires an operator-configured endpoint; the manifest host is not used by this source scaffold. |
| 12 | OddsBench | Disabled | Intended odds benchmark | Unknown | No verified resource path, authentication contract, payload, or stats mapping. |
| 13 | `livescoreFootball` | Disabled | Intended World Cup live scores | Unknown | The manifest gives a host but no verified match-stat endpoint or payload. |
| 14 | FootballVideos | Disabled | Intended video embed metadata | Unknown | The listed `videos.example.com` host is a placeholder domain; video embeds are not canonical statistics. It is never contacted. |
| 15 | StrikerAPI | Disabled | Intended xG, lineups, player Elo | Manifest claim: 500/month; unverified | `STRIKERAPI_KEY` is reserved, but no resource path, provider-native fixture ID flow, or response schema is verified. |
| 16 | PitchAPI | Disabled | Intended xG and shot coordinates | Manifest claim: unlimited / 77 leagues; unverified | `PITCHAPI_KEY` is reserved; the advertised host/path and response contract are not verified. |
| 17 | PlayerElo | Disabled | Intended player Elo and xG | Manifest claim: 500/month; unverified | `PLAYERELO_KEY` is reserved; player ratings do not map to team match statistics without an explicit model contract. |
| 18 | KickoffAPI | Disabled | Intended xG and odds | Tier/rate limit unknown | `KICKOFFAPI_KEY` is reserved; no resource path or response schema is verified. Odds are not canonical stats. |
| 19 | FootballLeagues | Disabled | Intended standings and xG | Tier/rate limit unknown | `FOOTBALLLEAGUES_KEY` is reserved; no resource path, identity lookup, or response schema is verified. |
| 20 | FootyStats | Disabled | Intended BTTS, totals, corners | Manifest claim: 100/day; unverified | `FOOTYSTATS_KEY` is reserved; the manifest gives no verified resource path or payload schema. |
| 21 | Lumify | Disabled | Intended betting splits | Tier/rate limit unknown | `LUMIFY_KEY` is reserved; betting splits are not canonical team statistics and no endpoint contract is verified. |
| 22 | FDB4 | Disabled | Intended large historical match database | Manifest claim: free personal; unverified | `FDB4_KEY` is reserved; no verified API resource or response schema is supplied. A historical database is not assumed to be a live match-stat API. |
| 23 | FootballMashape | Disabled | Intended squads and scorers | Tier/rate limit unknown | `FOOTBALL_DATA_MASHAPE_KEY` is reserved; no verified resource path, provider host contract, or normalizer exists. |
| 24 | Transfermarkt | Disabled | Intended injuries, suspensions, player values | Unknown | The wrapper host is listed without a verified resource path/schema. Injury context is not a canonical `SourcePayload` field. |
| 25 | API-Football | Needs-Key | Broad match statistics; pre-match team/season history | Account-plan dependent | Existing handler requires `API_FOOTBALL_KEY` or legacy `FOOTBALL_API_KEY`; it resolves the provider-native fixture ID rather than reusing an ESPN ID. |
| 26 | OpenFootAPI | Needs-Key | xG and shot-map statistics for live/completed fixtures | Existing env docs state 5,000 requests/month on Starter; xG requires Developer+ | Existing handler requires `OPENFOOT_API_KEY`; fixture lookup is by date and ordered team names. Pre-match fixtures are skipped. |
| 27 | Highlightly | Needs-Key | Match statistics and highlights | Account-plan dependent | Existing handler requires `HIGHLIGHTLY_KEY`, uses the documented `x-rapidapi-key` header, and resolves Highlightly-native match IDs. |
| 28 | Understat | Active | Big-Five xG, xGA, goals, shots; pre-match historical averages | Provider limit not verified | Existing source was already registered and remains enabled for mapped leagues/states. No key required. |
| 29 | FBref | Active | Mapped-league xG/shots and season-to-date team rates | Local handler throttles requests to one per second; provider limit unknown | Existing source was already registered and remains enabled. Pre-match behavior is restricted to the supported season-to-date fields. |
| 30 | OpenLigaDB | Active | German-league goals and clean-sheet results | Provider limit not verified | Existing source was already registered and remains enabled for supported completed German fixtures. |
| 31 | datafc | Needs-Endpoint | Fields returned by the configured JSON sidecar | Operator-defined | Existing source requires `DATAFCC_ENDPOINT`; this repository does not bundle the Python package or assume a third-party response. |
| 32 | StatsBomb | Disabled | Historical open-data xG/shots | Static/historical dataset | Kept registered but disabled as requested; not treated as a live API. |
| 33 | `worldcup2026` | Disabled | Tournament-specific historical/live results | Provider limit not verified | Kept registered but disabled as requested; tournament-only scope. |
| 34 | GitHubDatasets | Disabled | Historical football-data goals/cards | GitHub API plan/IP limits | Kept registered but disabled as requested; historical dataset fallback, not a live match-stat API. |

### Activation and field-integrity rules

- An entry marked **Disabled** has `available: () => false` or is wrapped to return false. Setting a key does not activate it.
- Disabled scaffolds use an empty capabilities list. They cannot appear to fill a canonical field, trigger a source request, or turn a rating/odds/weather/injury value into xG or goals.
- New-source raw-response diagnostics are emitted through the shared source context and capped at 2,048 characters. Credentials and request URLs are not logged.
- The Bzzoiro source returns only completed-match xG values reported by its existing stats contract (`actual`, then provider-supplied `estimated` if `actual` is null). Missing values remain null; the adapter does not calculate or synthesize a match observation.
- SportScore's direct-ID fallback checks the returned team identity unless the ID is explicitly namespaced `sportscore:`. A numeric ESPN identifier is never assumed to be a SportScore identifier.

## Oracle Top-10 coverage gate

The pre-match route now classifies the inspected DeepStatsVector as Real at **50% coverage**. Its 16 slots are the home/away values for eight fields: xG, goals, goals conceded, shots, shots on target (SOT), corners, yellow cards, and fouls. Raw shots are populated only from a canonical observation or a sufficiently sampled profile mean and retain source provenance.

This reduces the field-coverage gate; it does **not** guarantee a Top 10 for every match. Engine evidence, market availability, selector confidence/verifiability gates, and the existence of qualified markets still apply. No gate change fabricates inputs or bypasses the selector.

## Separate systems not counted in the 34

- **ESPN** — fixture identity, summaries, form, boxscores and some market context are consumed by the engine, but ESPN is not a canonical `SourceHandler` in this manifest.
- **The Odds API / Football-Data.org / OpenFootball** — separate odds, competition-data, or fixture/history paths; they are not additional entries in this 34-source stats registry.
- **Bzzoiro** was previously used by the Value Accumulator/enrichment path; its xG stats adapter is now also registered as one of the 22 additions. It is counted once, not twice.

## Python SDKs, MCP servers, and datasets not counted as live HTTP sources

The earlier candidate filter itself is not stored as a machine-readable list in this checkout. These are the concrete exclusions identifiable from the repository; the list should not be interpreted as a reconstruction of candidates that are not present here.

| Excluded item | Type | Reason not counted as a direct live HTTP `SourceHandler` |
|---|---|---|
| `soccerdata` | Python SDK / optional bypass | `pythonScraperAdapters.ts` launches a fixed script only for configured 403 fallback; it is not an always-on provider endpoint. |
| Qiuxiaoce bypass script | Python bridge | It requires `QIUXIAOCE_BYPASS_URL`, is fallback-only after a primary 403, and calls the operator endpoint rather than a direct Qiuxiaoce API. |
| `sportscore-mcp` | MCP package | Present as an npm dependency, but no canonical source handler imports it; an MCP transport is not counted as an HTTP provider. |
| `sportsdata-mcp` | MCP server reference | Mentioned in legacy Oracle comments as a possible route for FootyStats/FBref/WhoScored, but no server integration or credentials are wired in this registry. |
| StatsBomb Open Data | Historical dataset | Historical-only; disabled in this manifest, not a live API. |
| GitHubDatasets / football-data CSVs | Historical datasets | Historical fallback data is not a new live match-stat API; GitHubDatasets is disabled in this registry. |
| `worldcup2026` data | Tournament dataset/feed | Tournament-only and disabled here. |
| OpenFootball data | Fixture/history feed | Used in separate fixture/form fallback paths; not a new canonical match-stat handler. |
| Understat shot CSV archive | Historical dataset | Used by historical/backtest tooling; the existing Understat live source remains a separate registered handler. |

## Configuration

New key names are documented in `.env.example`. Several key tiers/rate limits quoted in the supplied manifest are explicitly marked **unverified**; confirm them with each provider before enabling a real adapter. `API_FOOTBALL_KEY`, `OPENFOOT_API_KEY`, `HIGHLIGHTLY_KEY`, `BZOOIRO_KEY`, and `DATAFCC_ENDPOINT` already have existing integrations/configuration. No real secrets belong in `.env.example`.

## Verification boundaries

- TypeScript and unit tests can verify registration, disabled gates, normalization, and the route's 50% threshold using mocked HTTP responses.
- No live calls to the listed provider hosts were made in this change. The execution sandbox does not have access to those hosts; setting a key or receiving an HTTP 200 would also not prove a payload contributes canonical fields.
- No Termux device or running deployment was available in this session, so actual Termux source success/failure logs and a clicked-match Top-10 result cannot be reported as observed. Production logs are emitted as `[aggregator] <source> → SUCCESS|FAIL` for actual source attempts and `[aggregator] <source> → SKIP (...)` for no-network gates.
- A repository-wide grep finds pre-existing `Math.random`, `seededRng`, and `proxy` references in legacy prediction/modeling, simulation/backtest, retry, and explanatory code. Those are not source-adapter values introduced by this registry. This patch adds no synthetic provider payloads and does not change those separate model calculations.
