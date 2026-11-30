# API Key & Data-Layer Verification

> Run this on **your Termux device**, where `.env.local` and Neon actually live.
> This sandbox has no keys, so nothing here can be confirmed from my side.

The script grades **what the endpoint returns**, not the HTTP status.
A `200` with `[]`, `null`, or mock data is a **fail**. That is the whole point.

---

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
| `ODDS_API_KEY` | `/api/accumulator`, `/api/arbitrage`, `/api/value-bets` | the-odds-api.com |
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
| `HTTP_HOST_FAILURE_THRESHOLD` | `2` | Consecutive transport failures before a host is short-circuited. |
| `HTTP_HOST_OPEN_MS` | `60000` | How long a short-circuited host stays skipped. |

**Measured effect** (cold process, this environment, ESPN/TheSportsDB/OpenLigaDB all unreachable):

| Endpoint | Before | After |
|---|---|---|
| `/api/fixtures?days=7&stats=0` | 48.4s | **4.4s** |
| `/api/fixtures?days=7` (crests) | 48.8s | **0.28s** warm |
| `/api/arbitrage` | 20s timeout, cached the failure 1h | **0.04s**, complete scan |
| `/api/accumulator` | "Not enough upcoming matches" | **✅ 7 slips**, cached 15 min |

The 48.4s was almost entirely waiting on hosts that never answered: UEFA sweep 29.6s, discovery 8.3s, fallbacks 8.6s. Each dead host was retried 3× × 6s, up to 12s per call, and nothing remembered it was dead. The host breaker fixes that once for every endpoint.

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
