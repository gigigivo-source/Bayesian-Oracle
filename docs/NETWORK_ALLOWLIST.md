# Network allowlist — outbound hosts

The canonical stats service uses outbound HTTPS for its live provider adapters.
When egress is blocked, those providers return `network-error`; configured local
or operator-managed sources may still contribute, but `/api/stats/...` can be
partial or return `stats: null`. Connectivity checks distinguish egress failure
from a provider that answered without usable match data.

That failure is indistinguishable from "this league has no data" unless you
check connectivity — which is exactly what `GET /api/diagnostics/connectivity`
is for. Run it first whenever coverage looks universally empty.

## Required hosts

All hosts are HTTPS on port 443.

| Host | Used by | Key required |
|---|---|---|
| `sportscore.com` | SportScore handler — aggregator priority #1 | no |
| `api-football-v1.p.rapidapi.com` | API-Football v3 fixtures and match/team statistics; odds endpoints are not part of the approved pricing path | `RAPIDAPI_KEY` (legacy API-Football aliases accepted) |
| `sports.bzzoiro.com` | Bzzoiro completed/pre-match canonical xG and rolling team xG, Value Accumulator consensus odds, and V4 fallback — aggregator priority #3 | `BZOOIRO_KEY` |
| `api.football-data.org` | Football-Data.org v4 results/standings (free tier, 10 req/min) | `FOOTBALL_DATA_KEY` |
| `api.open-meteo.com` | Open-Meteo forecast weather context | no |
| `archive-api.open-meteo.com` | Open-Meteo historical weather context | no |
| `fantasy.premierleague.com` | Public FPL fixture difficulty and player-form context | no |
| `api.the-odds-api.com` | Approved The Odds API h2h/totals bookmaker prices for live odds, match, arbitrage, VA, and V4 when blending is enabled | `THE_ODDS_API_KEY` (or legacy `ODDS_API_KEY`) |
| `site.api.espn.com` | ESPN fixtures, summary boxscores, and pre-match rolling goal averages — priority #4 (ESPN-native event IDs only) | no |
| `raw.githubusercontent.com` | StatsBomb handler; tennis Sackmann season CSVs (`/api/tennis/predictions`) | no |
| `api.github.com` | GitHubDatasets historical JSON and OpenFootball fixture/history fallbacks; explicitly invoked local archive tools use a pinned public mirror | no (optional `GITHUB_TOKEN` raises the API rate limit) |
| `a.espncdn.com` | Team/league crests (UI imagery) | no |
| `www.thesportsdb.com` | TheSportsDB fixture/catalogue and team-context consumers (not canonical match stats) | no (free-tier test key default; optional `THESPORTSDB_KEY`) |
| `r2.thesportsdb.com` | TheSportsDB team-crest image CDN | no |
| `understat.com` | Understat handler — xG | no |
| `api.openligadb.de` | OpenLigaDB handler — German football | no |
| `soccer.highlightly.net` | Highlightly match lookup/statistics and `/api/highlights` — `x-rapidapi-key` auth | `HIGHLIGHTLY_KEY` |
| `mcp.strikerapi.com` | StrikerAPI native match lookup, history and boxscore (`/v1/list_games`, `/v1/get_game`) — `x-api-key` auth | `STRIKER_API_KEY` (local adapter aliases: `STRIKERAPI_API_KEY`, `STRIKERAPI_KEY`, `STRIKER_API_TOKEN`; alias names are not provider-defined) |
| `api.pitchapi.dev` | PitchAPI native date lookup and match statistics (`/v1/date/{date}`, `/v1/matches/{id}/stats`) — `X-API-KEY` auth | `PITCH_API_KEY` |
| `worldcup2026-api.vercel.app` | worldcup2026 handler | no |
| `www.tennis-data.co.uk` | Tennis odds layer — per-tournament CSVs (HTTP, not HTTPS) | no |

The canonical multi-feed registry also supports operator-managed normalized
source endpoints. Each `ORACLE_SOURCE_<ID>_URL` must use HTTPS; add that endpoint's
host to the deployment egress allowlist before setting it. Optional credentials
belong in the matching `ORACLE_SOURCE_<ID>_TOKEN`, never in the URL.

### Deregistered canonical-stat providers

FBref and TheSportsDB are not registered for canonical match-stat fetching,
and neither is included in the per-source stats health probes. The FBref
normalizer is retained for reference/tests but has no active production stats
path. TheSportsDB's `www` host remains in use by separate fixture/catalogue and
team-context integrations, while `r2.thesportsdb.com` serves crest images; those
consumers are intentionally preserved. The general connectivity diagnostic does
not currently probe these adjacent TheSportsDB paths, so its summary is not proof
that TheSportsDB fixture/profile/crest egress is available.

### `soccer.highlightly.net` unreachable

If the Highlightly handler logs

```
[Highlightly] Host unreachable — check network allowlist for soccer.highlightly.net.
```

then egress to `soccer.highlightly.net` is blocked in this environment (DNS /
TLS / firewall). It is an **environment** problem, not a data problem: the
handler skips gracefully and the rest of the source chain keeps going. Add
`soccer.highlightly.net` to the allowlist (table above) and confirm with

```bash
curl -s localhost:3000/api/diagnostics/data-sources | jq '.sources[] | select(.source=="Highlightly")'
```

which shows the live probe outcome, the key state and the last attempt time.
The stats handler resolves a numeric Highlightly match ID via `/matches` before
requesting `/statistics/{matchId}`; the ESPN event ID is never reused as a
Highlightly ID. The separate highlights client uses this same host and sends
`x-rapidapi-key` as documented.

### Secondary hosts

Referenced by non-aggregator routes; allowlist them if you use those features.

| Host | Used by |
|---|---|
| `api.football-data.org` | `/api/football-data`, `src/lib/engine/dataMesh.ts` (`FOOTBALL_DATA_KEY`) |
| `sports.core.api.espn.com` | ESPN core API (supplementary team metadata) |
| `footballapi.premierleague.com` | Official Premier League feed |
| `www.legaseriea.it` | Serie A official feed |
| `www.openligadb.de` | OpenLigaDB web host (alongside `api.openligadb.de`) |

## Corrections to the commonly-quoted 8-domain list

The list circulated during the audit does not match the hosts the code actually
requests. Allowlisting it verbatim would leave several sources blocked:

| Quoted | Actual | Note |
|---|---|---|
| `sportscore.io` | `sportscore.com` | `sportscore.io` appears only in a comment in `src/lib/data/sources/sportscore.ts` as a spec alternative. The live `BASE` constant is `https://sportscore.com`, overridable via `SPORTSCORE_BASE`. Allowlist `.com`; add `.io` only if you set that override. |
| `api.thesportsdb.com` | `www.thesportsdb.com` | Fixture/team-context REST calls use `www.`; the separate crest CDN is `r2.thesportsdb.com`. These are not canonical match-stat requests. |
| `openligadb.de` | `api.openligadb.de` | Bare domain will not match the API subdomain in a host-exact allowlist. |
| *(absent)* | `site.api.espn.com` | **Missing from the quoted list.** This supplies the fixture feed itself — without it there are no matches to fetch stats for, so the entire app is empty regardless of the other ten hosts. |
| *(absent)* | `soccer.highlightly.net` | **Missing.** The documented Highlightly football API base is `https://soccer.highlightly.net`, not `api.highlightly.com`. |
| *(absent)* | `worldcup2026-api.vercel.app` | **Missing.** |

## Tennis (second sport)

`/api/tennis/predictions` and `/tennis` need three hosts:

| Host | Role |
|---|---|
| `raw.githubusercontent.com` | Jeff Sackmann `tennis_atp` / `tennis_wta` season CSVs (results + aces/DFs/BPs). The canonical `JeffSackmann/*` repos went offline mid-2026, so the loader races the maintained mirrors (`Kadantte/tennis_atp`, `jasonmauss/tennis_atp`, …) and takes the highest-priority mirror that answers. |
| `www.tennis-data.co.uk` | Per-tournament results + betting-odds CSVs (plain HTTP: `http://www.tennis-data.co.uk/{year}/{slug}.csv`, `{year}w/` for the WTA). Every file is optional and fails soft. |
| `site.api.espn.com` | The tennis singles scoreboard — the source of upcoming ATP/WTA fixtures. |

When all three are blocked the page stays honest: no fixtures are shown, the
rating tables are empty, and every failed source is listed under "Data source
status" on the empty state.

## Verifying

```bash
curl -s localhost:3000/api/diagnostics/connectivity | jq '.summary, .blockedHosts'
```

`summary.allReachable: true` means every host in that diagnostic's probe list
answered; it does not attest hosts that are intentionally not probed, including
TheSportsDB's separate fixture/profile/crest paths. Any listed host in
`blockedHosts` is still firewalled. A host counts as reachable if it answers at
all — `404`, `429` and `5xx` all prove the connection succeeded; only
`network-error` and `timeout` indicate a block.

For the source-level view (which source last succeeded, which failed and
**why** — the same data the end-of-walk `[aggregator]` log line prints), use
the per-source health endpoint:

```bash
curl -s localhost:3000/api/diagnostics/data-sources | \
  jq '.summary, (.sources[] | {source, status, reachable, keyValid, lastSuccessAt, lastFailureShort})'
```

`diagnostics.perSourceFailures` in the same response carries the exact
per-source failure reasons of the aggregator's most recent walk.
