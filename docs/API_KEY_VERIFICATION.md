# API Key & Data-Layer Verification

> Run this on **your Termux device**, where `.env.local` and Neon actually live.
> This sandbox has no keys, so nothing here can be confirmed from my side.

The script grades **what the endpoint returns**, not the HTTP status.
A `200` with `[]`, `null`, or mock data is a **fail**. That is the whole point.

---

## Credentials required for live legacy-Oracle proof

A live proof requires configured upstream credentials and a reachable upcoming Tier-1 fixture. Put keys in the repository-root `.env.local` (recommended for local development) or `.env`. Both files are git-ignored. Never commit credentials or paste them into a PR or chat.

```dotenv
BZOOIRO_KEY=your_bzzoiro_key
THE_ODDS_API_KEY=your_the_odds_api_key
```

`THE_ODDS_API_KEY` is the preferred The Odds API variable; `ODDS_API_KEY` remains supported as a backward-compatible alias. Configure both Bzzoiro and The Odds API for full price-source coverage; the acceptance proof needs at least one to return a real quote. `API_FOOTBALL_KEY` (or `FOOTBALL_API_KEY`) is an optional additional stats/odds source. FBref, StatsBomb, Understat, and the public GitHub historical dataset do not require API keys, but have league/state coverage limits.

After configuring keys and confirming provider access, run:

```bash
npx tsx scripts/verify-legacy-oracle.ts --days 14
```

The script emits its JSON proof only when it finds a real deep-source field attribution and a matching provider quote with positive edge and Kelly in `(0, 0.25]`. Missing providers, keys, or a qualifying fixture produce a non-zero exit and a reason, never fabricated proof. A configured key alone does not guarantee a proof payload.

## 1. Start the app

```bash
cd ~/Bayesian-Oracle
npm run build          # skip if you already have a .next directory
npm run start          # leave this running; open a second Termux session
```

In the second session:

```bash
cd ~/Bayesian-Oracle
npm run verify:keys
```

Default target is `http://localhost:3000`. Point it elsewhere with:

```bash
npm run verify:keys -- --base http://127.0.0.1:3000
npm run verify:keys -- --json > api-health.json   # machine-readable copy
```

## 2. Read the output

Each check prints three things: a grade, the evidence, and the key behind it.

```
❌  /api/live
    Failed — HTTP 502 — upstream failed
      · HTTP 502 in 982ms
      · {"error":"Live scoreboard is temporarily unavailable."}
    ↳ Verify API_FOOTBALL_KEY is not expired/rate-limited at https://dashboard.api-football.com
```

| Grade | Meaning |
|---|---|
| ✅ | Real data came back: real club names, odds > 1.00, actual crest image URLs |
| ⚠️ | Connected but empty or limited — key works, upstream had nothing to give |
| ❌ | Auth failure, rate limit, or a code/DB bug |

The run ends with a summary that **names each failing key**, plus the exact URL to check it.

**The script never prints a key value** — only whether it is set and how long it is.

Exit code is `1` if anything failed, `0` only when everything is ✅/⚠️ with no ❌.

## 3. What each key powers

| Key | Endpoints | Where to check it |
|---|---|---|
| `DATABASE_URL` | `/api/health`, `/api/slips`, `/api/performance`, `/api/value-bets` | Neon dashboard → connection string |
| `API_FOOTBALL_KEY` (or `FOOTBALL_API_KEY`) | `/api/live`, `/api/accumulator`, arbitrage odds | dashboard.api-football.com |
| `FOOTBALL_DATA_KEY` | `/api/standings` | football-data.org/client/register (10 req/min free) |
| `THE_ODDS_API_KEY` (`ODDS_API_KEY` legacy alias) | `/api/accumulator`, `/api/arbitrage`, `/api/value-bets`, legacy Oracle proof | the-odds-api.com |
| `THESPORTSDB_KEY` | team crests in `/api/fixtures` | thesportsdb.com (falls back to public key `3`, ~30 req/min) |

## 4. Performance tuning (added after the 86s/81s report)

Three knobs, all optional, all with sane defaults:

| Variable | Default | What it does |
|---|---|---|
| `ARBITRAGE_FEED_TIMEOUT_MS` | `90000` | How long arbitrage waits for `/api/fixtures`. Was 20s — shorter than the feed's own cold sweep, so the first call after every restart always timed out and cached that verdict for an hour. |
| `ACCUMULATOR_CACHE_TTL_MS` | `900000` (15 min) | Response cache for the accumulator. Was **no cache at all**. |
| `FIXTURES_TIMING` | unset | Set to `1` to log per-phase fixture timings. |

Also in the shared HTTP client:

| Variable | Default | What it does |
|---|---|---|
| `HTTP_HOST_FAILURE_THRESHOLD` | `5` | Consecutive transport failures before a host is short-circuited. |
| `HTTP_HOST_OPEN_MS` | `60000` | How long a short-circuited host stays skipped. |
| `HTTP_TIMEOUT_MS` | `15000` | Default per-attempt timeout for non-ESPN sources. |
| `HTTP_TOTAL_TIMEOUT_MS` | `15000` | Default total-call timeout for non-ESPN sources. |
| `HTTP_HARD_TIMEOUT_MS` | `15000` | **Hard ceiling** for non-ESPN requests, including the response body. |
| ESPN request budget | `30000` | ESPN's explicit per-request and total-call ceiling. |
| `HTTP_LATENCY_BUDGET_MS` | `2500` | A host that CONSISTENTLY answers slower than this is skipped like a dead one. |
| `HTTP_LATENCY_SAMPLES` | `3` | Consecutive successful-but-slow calls before a host is demoted. |

### The hard ceiling (what actually enforces the timeout)

`HTTP_HARD_TIMEOUT_MS` is a **flat cap on one non-ESPN request**, applied to the
socket and response body together. ESPN has a separate 30-second hard budget.
A caller may request a lower timeout; no request can exceed its host's hard
ceiling, while shorter route deadlines remain in force.

Prove it on your device with the harness (no keys needed):

```bash
npx tsx scripts/prove-timeout.ts
```

It starts a deliberately slow server and asserts real behaviour:

```
PASS  fast request succeeds  —  59ms
PASS  slow headers aborted at test ceiling  —  3004ms (test ceiling 3000ms, server delays 5000ms)
PASS  slow body aborted at test ceiling  —  3001ms (headers instant, body drips for 5000ms)
PASS  breaker remains closed after 4 of five failures  —  failure 4 recorded
PASS  five timeouts trip the breaker and the sixth call is skipped  —  five dials, open=true, skipped call=0ms (no dial)
```

### Slow is not the same as dead

The failure breaker only fires on requests that **fail**. On a network where
ESPN is alive but slow, nothing ever fails — so nothing tripped, and a sweep
that fans out over 200 competitions inherited that latency 200 times. That is
the difference between a developer machine (host blocked → skipped in 2 calls)
and a phone on a congested link (host alive at 4s/call → never skipped).

Two changes fix that:

1. **Latency budget.** A host whose median response exceeds
   `HTTP_LATENCY_BUDGET_MS` for `HTTP_LATENCY_SAMPLES` calls in a row is skipped
   for `HTTP_HOST_OPEN_MS`, exactly like a dead one. It re-probes afterwards.
2. **Provider scoring** (`src/lib/providerScore.ts`). Sources are ranked by what
   this process has actually measured, so the ordering adapts to the device
   instead of to the author's laptop.

And the fixture sweep gives ESPN its own sub-budget, so a slow ESPN can no
longer consume the entire sweep and starve the fallbacks:

| Variable | Default | What it does |
|---|---|---|
| `FIXTURES_ESPN_BUDGET_FAST_MS` | `45000` | ESPN's slice of the sweep when it probes fast. |
| `FIXTURES_ESPN_BUDGET_SLOW_MS` | `8000` | ESPN's slice when it probes slow. The fallbacks get the rest. |
| `ESPN_PROBE_BUDGET_MS` | `3000` | How long the probe waits before calling ESPN unusable. |
| `ACCUMULATOR_FEED_TIMEOUT_MS` | `45000` | How long the accumulator waits for the fixture feed. Was 120s. |
| `ACCUMULATOR_ANALYSE_BUDGET_MS` | `30000` | Past this, the engine runs without per-match summaries. |
| `FIXTURES_CREST_BUDGET_MS` | `4000` | Wall-clock ceiling on crest resolution per request. |
| `FIXTURES_CREST_MAX_LOOKUPS` | `6` | TheSportsDB lookups allowed per request. |

**Measured effect** (cold process, this environment, ESPN/TheSportsDB/OpenLigaDB all unreachable):

| Endpoint | Before | After |
|---|---|---|
| `/api/fixtures?days=7&stats=0` | 48.4s | **4.4s** |
| `/api/fixtures?days=7` (crests) | 48.8s | **0.28s** warm |
| `/api/arbitrage` | 20s timeout, cached the failure 1h | **0.04s**, complete scan |
| `/api/accumulator` | "Not enough upcoming matches" | **✅ 7 slips**, 0.28s |
| Team crests | 0 of 168, 101s on device | **168 of 168**, +0ms |
| `/api/value-bets` | `500 {"error":"Failed"}` | **503** naming the cause |

At the time of that measurement, the 48.4s was almost entirely waiting on hosts that never answered: UEFA sweep 29.6s, discovery 8.3s, fallbacks 8.6s. Runtime defaults have since changed: ordinary source calls are capped at 15 seconds, ESPN at 30 seconds, and the HTTP host breaker opens after five consecutive transport failures.

### Crests: why 778 requests is now zero

Crests were never fetched. `openfootball` — the source that serves the feed when
ESPN is blocked or slow — carries no imagery at all, and its rows hardcoded
`logo: null`. Adding "look up every team in TheSportsDB" would have produced 778
requests against a 30/minute free tier: 26 minutes of throttling.

Resolution is now cheapest-source-first:

1. **Identity map** — 210 known clubs mapped to their CDN crest URL. Zero
   requests. A 7-day window resolved **96/96 teams in 2ms**.
2. **API-Football** — one request per *league* (its `/teams?league=` response
   carries `team.logo`), not per team. Only used when the key is set.
3. **TheSportsDB** — last resort, hard-limited to 20 requests/minute and 6 per
   page request, so it can degrade to "some crests missing" but never to a
   stalled page.

## 5. Known false alarms

These are **not** key problems — do not chase the key:

- **`/api/arbitrage` ⚠️ on the first call.** A cold fixture cache makes the scan time out and return `partial: true`. Warm `/api/fixtures` first, then re-run. A genuinely empty board returns `matchesFetched > 0, matchesPriced: 0` with an honest message — that is correct behaviour, not a defect.
- **`/api/standings` ❌ saying "FOOTBALL_DATA_KEY is not set".** That is now accurate, not a guess — the route reports the real upstream reason. It reads `football-data.org` first and falls back to ESPN only if the key is missing or rejected.
- **`/api/value-bets` ❌ with a bare `500 "Failed"`.** That is usually the database layer, not the odds key. Check `/api/health` first.

## 6. If the database fails

`DATABASE_URL` set but the DB is unreachable or has no tables fails exactly like a missing key.
Follow `docs/DATABASE_SETUP_TERMUX.md` §6 (`npm run db:push`), then confirm:

```bash
psql "$DATABASE_URL" -c '\dt'     # expect 23 tables
curl -s localhost:3000/api/health # expect {"ok":true}
```

---

## Send back

Paste the summary block (`✅ Working … ⚠️ Partial … ❌ Failing …` plus the list of failing keys).
If a key fails, that output names it and the dashboard URL to test it against — no guessing.
