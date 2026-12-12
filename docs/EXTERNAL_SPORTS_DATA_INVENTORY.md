# External sports data inventory (historical snapshot)

**Audit date:** 2026-12-05  
**Scope:** football match discovery, canonical match statistics, real xG, market odds, and cached team profiles used by the standard real-data engine.

This is the 2026-12-05 inventory snapshot. The current canonical registry has 34 entries and is documented in [`DATA_SOURCES.md`](./DATA_SOURCES.md); the older source table below is retained for audit history and must not be treated as current enablement or priority. A registered handler is not a guarantee of provider coverage. For the previous capability matrix see [`SOURCE_COVERAGE_MATRIX.md`](./SOURCE_COVERAGE_MATRIX.md); for current egress allowlist guidance see [`NETWORK_ALLOWLIST.md`](./NETWORK_ALLOWLIST.md).

## Fixture and team context

| Source | Role in the engine | Availability / limitations |
|---|---|---|
| ESPN | Fixture discovery, event IDs, team/league metadata, recent form, head-to-head, lineups and boxscores; the scoreboard/summary can include market odds. | Public feed; no API key. The standard ESPN summary does not provide xG; xG is taken from separate reported-data providers. |
| Team profile mesh | Cached team-level distributions for secondary rates (shots, corners, cards, fouls, possession, passes, etc.). | Read through the optional database-backed profile cache. Provider lineage is carried with profiles; unavailable profiles do not become synthetic observations. |

## Registered canonical match-stat sources (audit-time 12-handler snapshot)

At the audit date these handlers fed the priority-ordered `StatsAggregator`; the production path and registry have since changed. The current 34-entry manifest, fail-closed rules, and active/disabled status supersede this table. The older handlers could return partial data, leaving missing values null.

| Priority | Source | Enablement and pre-match scope |
|---:|---|---|
| 1 | SportScore | General football source; no key. Fixture identity and provider coverage can still prevent a response. |
| 2 | API-Football | `API_FOOTBALL_KEY` or `FOOTBALL_API_KEY`. Upcoming fixtures use historical team statistics; live/finished fixtures prefer match statistics. Fixture IDs are resolved against API-Football, not copied from ESPN. Pre-match team search includes the fixture league and season, and accepts only strict team-name matches. |
| 3 | OpenFootAPI | `OPENFOOT_API_KEY`; a Developer+ plan is required for xG. For live/finished matches, the handler resolves a unique OpenFoot fixture by date and ordered team names, then uses the returned native match ID. The xG endpoint is not called for pre-match fixtures. |
| 4 | StatsBomb | Open-data match archive; only completed matches in supported top-five domestic leagues. |
| 5 | datafc | Operator-owned JSON sidecar; configured with `DATAFCC_ENDPOINT`. The repository does not import the Python package or verify a third-party package API. |
| 6 | worldcup2026 | Completed matches in the supported FIFA World Cup slugs only. |
| 7 | FBref | Mapped competitions only. A pre-match request uses the league page for season-to-date corner/card averages only; it does not request a nonexistent match report. Other states may resolve a Big-Five match report and retain available season averages if the report is absent. |
| 8 | TheSportsDB | Event statistics where available; may use recent-result goal averages for pre-match or state-unknown queries. Uses its public tier when no key is configured. |
| 9 | Understat | Completed Big-Five league matches provide match-event xG/shots. Upcoming mapped Big-Five fixtures use only season-to-date xG/goals from completed Understat league-page rows strictly before kickoff; the target fixture and future results are excluded. |
| 10 | OpenLigaDB | Completed fixtures in mapped German leagues; score-focused fields. |
| 11 | Highlightly | `HIGHLIGHTLY_KEY`; `soccer.highlightly.net` with `x-rapidapi-key`. Match lookup uses date + ordered team names, then its returned numeric match ID for `/statistics/{matchId}`; explicit pre-match fixtures are skipped. |
| 12 | GitHubDatasets | Active historical fallback through the GitHub Contents API for published Big-Five seasons (2014-15 through 2024-25); post-match only. Current/upcoming fixtures and unsupported seasons are skipped without a request. Optional `GITHUB_DATASET_URLS` can override with operator-provided historical CSVs. |

At the audit date, the registry and priority order contained 12 handlers. The current 34-source list and scope/credential status are authoritative in [`DATA_SOURCES.md`](./DATA_SOURCES.md).

## Separate market and xG enrichment paths

The standard real engine uses `src/lib/data/matchEnrichment.ts` after the canonical stats/profile decision. These integrations are separate from the canonical stat payload because odds are market evidence and Bzzoiro xG has its own source lineage.

| Source | Role and ordering | Configuration / safeguards |
|---|---|---|
| The Odds API | First fallback for missing home/draw/away 1X2 outcomes; league-wide payload reused across fixtures. Its actual per-bookmaker market quotes are retained for Oracle price/edge matching. | `THE_ODDS_API_KEY` (or legacy `ODDS_API_KEY`); supported league-to-sport mapping required. The match engine bypasses the persistent VA database cache and uses a process-local in-memory cache. |
| API-Football odds | Second 1X2 fallback, only for outcomes still missing after The Odds API. Reuses API-Football fixture resolution and selects the best available decimal price per outcome before converting to American odds. | `API_FOOTBALL_KEY` or `FOOTBALL_API_KEY`; the account plan must allow the `/odds` endpoint. |
| Bzzoiro | Final 1X2 consensus-odds fallback and optional xG enrichment. For completed fixtures it prefers event xG; otherwise it can project team xG from rolling xG-for/xG-against averages. | `BZOOIRO_KEY`; an event must resolve by date/team names. Rolling projections use only finished-match xG observations, require at least three samples for every contributing average, and retain the sample count and source label. |

Fallback order is per outcome: earlier real quotes win, while later providers may fill only missing outcomes. The engine records the actual market provider in notes and deep-stat source metadata. xG source, per-side lineage, rolling sample counts, and provider attempts flow into lambda status/provenance; rolling xG is labeled `form-derived`, not a match observation.

## Point-in-time rule and operational status

Runs with an explicit historical cutoff use cutoff-filtered team profiles only: current canonical providers are not fetched, and un-timestamped caller summaries, market quotes, xG, scores, and live state are excluded. The separate odds/xG enrichment still records per-provider skips without making requests. Provider attempts fail soft and log a reason such as missing key, unsupported scope, unresolved event, empty response, cooldown, or network failure; no key value is printed.

Runtime credentials belong in an ignored local environment file or deployment secret store, never in this inventory or source control. A missing key means the corresponding optional path is skipped; it does not imply the provider itself was contacted or that its coverage was tested.
