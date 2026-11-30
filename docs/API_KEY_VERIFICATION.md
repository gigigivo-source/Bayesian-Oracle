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

## 4. Known false alarms

These are **not** key problems — do not chase the key:

- **`/api/arbitrage` ⚠️ on the first call.** A cold fixture cache makes the scan time out and return `partial: true`. Warm `/api/fixtures` first, then re-run. A genuinely empty board returns `matchesFetched > 0, matchesPriced: 0` with an honest message — that is correct behaviour, not a defect.
- **`/api/standings` ❌ in pre-season.** The payload says so explicitly. An empty table before the season starts is not an `FOOTBALL_DATA_KEY` failure.
- **`/api/value-bets` ❌ with a bare `500 "Failed"`.** That is usually the database layer, not the odds key. Check `/api/health` first.

## 5. If the database fails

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
