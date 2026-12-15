# Database Setup — Termux (Android)

**Why this is required:** 28 API routes import `@/db`. Without `DATABASE_URL`,
`src/db/index.ts` throws `"DATABASE_URL is required"` on the first query, which
is why slips, bankroll, verification, settlement, performance and `/api/health`
all fail today. This guide turns them on.

**Time:** ~10 minutes. **Data cost:** about 60 MB of packages.

---

## 0. What we are building

```
Termux  →  PostgreSQL 16 (local)  →  app_db  →  23 tables  →  .env
              runs on 127.0.0.1:5432        created by `npm run db:push`
```

Everything stays on the phone. No account, no cloud, no API key.

---

## 1. Install PostgreSQL in Termux

```bash
pkg update -y
pkg install -y postgresql
```

Check the version — you should see 16.x:

```bash
postgres --version
```

---

## 2. Initialise the data directory

Postgres refuses to run until its cluster is initialised. **Do this once.**

```bash
mkdir -p $PREFIX/var/lib/postgresql
initdb $PREFIX/var/lib/postgresql
```

Expected output ends with:

```
Success. You can now start the database server using:
    pg_ctl -D /data/data/com.termux/files/usr/var/lib/postgresql -l logfile start
```

---

## 3. Start the server

```bash
pg_ctl -D $PREFIX/var/lib/postgresql start
```

Verify it is listening:

```bash
pg_isready
```

→ `127.0.0.1:5432 - accepting connections`

### Stop / restart

```bash
pg_ctl -D $PREFIX/var/lib/postgresql stop
pg_ctl -D $PREFIX/var/lib/postgresql restart
```

> **Every reboot of the phone stops Postgres.** Termux does not auto-start
> services. If the app suddenly reports "Database request failed" after a
> restart, `pg_ctl ... start` is the fix. Put it in your shell profile if you
> want it automatic (step 7).

---

## 4. Create the database

`initdb` creates a superuser named after your Android user (e.g. `u0_a371`).
Connect as that user — **no password is needed on localhost by default**.

```bash
createdb app_db
```

Confirm:

```bash
psql -l
```

You should see `app_db` in the list.

### Optional: set a password

If you prefer an explicit password over peer auth:

```bash
psql -c "ALTER USER $(whoami) WITH PASSWORD 'choose-a-password';"
```

Then use it in the URL in step 5. Either way works.

---

## 5. Create `.env`

The repository ships `.env.example` but **no `.env`** — that is the whole
problem. Create it at the repo root:

```bash
cd ~/Bayesian-Oracle
cp .env.example .env
```

Now edit the `DATABASE_URL` line. `whoami` prints your Postgres role name:

```bash
echo "Your role is: $(whoami)"
```

**No password (peer/local auth):**

```bash
DATABASE_URL=postgresql://u0_a371@localhost:5432/app_db
```

**With a password (from step 4):**

```bash
DATABASE_URL=postgresql://u0_a371:choose-a-password@localhost:5432/app_db
```

Replace `u0_a371` with the output of `whoami`.

> Write the whole `.env` line with no quotes and no trailing spaces. A trailing
> space becomes part of the password and produces an authentication error that
> looks like a wrong password.

The other keys in `.env.example` (`RAPIDAPI_KEY`, etc.) can stay empty unless you need those optional feeds.
The app runs without them; only the DB is mandatory.

---

## 6. Create the tables

The schema lives in `src/db/schema.ts` — **23 tables** — and versioned SQL
migrations are in `drizzle/`. For a brand-new local database, push the current
schema:

```bash
npm run db:push
```

Drizzle reads `drizzle.config.json` and creates missing tables; review its
proposed changes before confirming. For an existing database with schema drift,
back it up and apply the applicable migration rather than assuming the full
schema is present. In particular, the idempotent
`drizzle/0013_repair_slip_provenance_columns.sql` repairs the saved-slip and
value-bet provenance columns; its Termux command is documented in
`docs/LEGACY_SLIP_RECOVERY.md`.

### Verify

```bash
psql app_db -c "\dt"
```

You should see these 23:

```
accumulator_performance   league_odds_cache    saved_slips              va_scan_lock
bankroll                  market_stats         team_profiles            va_tickets
daily_pick_performance    performance_log      team_xg_cache
daily_picks               predictions          user_settings
error_log                 referee_stats        va_backtest_runs
                                                    va_backtest_tickets
value_bet_log             value_bet_performance  va_legs
```

Exact check — this should print **23**:

```bash
psql app_db -c "\dt" | grep -c "table"
```

---

## 7. Optimise the connection pool for a phone (recommended)

Neon-tuned defaults are too aggressive for a local phone database. Two settings
in `.env` help when the screen sleeps and connections drop:

```bash
PGPOOL_MAX=3
PGCONNECT_TIMEOUT_MS=5000
```

Optional — start Postgres with every new shell:

```bash
echo 'pg_ctl -D $PREFIX/var/lib/postgresql start >/dev/null 2>&1' >> ~/.bashrc
```

---

## 8. Verify the whole stack

**Terminal 1** — the app:

```bash
cd ~/Bayesian-Oracle
npm run build:verify && npm start
```

**Terminal 2** — the checks:

```bash
# 1. The database layer is alive
curl -s http://localhost:3000/api/health
# expect: {"ok":true}

# 2. Slips (was 500 "Database request failed")
curl -s http://localhost:3000/api/slips
# expect: {"slips":[...]}  (empty array is correct on a fresh DB)

# 3. Bankroll (was all zeros)
curl -s http://localhost:3000/api/bankroll
# expect: real numbers, zeros only until you place a bet

# 4. Value bets (was 500 "Failed")
curl -s http://localhost:3000/api/value-bets
# expect: a list, NOT {"error":"Failed"}
```

If `/api/health` returns `{"ok":false}` with HTTP 500, the app cannot reach
Postgres. Check, in this order:

1. `pg_isready` → is the server up?
2. `psql app_db -c "\dt"` → do the tables exist?
3. `echo $DATABASE_URL` inside a shell that loaded `.env`, or confirm the file
   is at the repo root and named exactly `.env` (not `.env.txt`).
4. `pg_ctl -D $PREFIX/var/lib/postgresql status`

---

## 9. What this unlocks

| Feature | Before | After |
|---|---|---|
| `/api/health` | 500 `{"ok":false}` | 200 `{"ok":true}` |
| Saved slips | 500 Database request failed | persists |
| Bankroll | zeros | real ledger |
| Value bets | 500 "Failed" | stored + verifiable |
| Verification / settlement | failing | settles |
| `/api/performance` | all-zero shell | real record |
| `/api/accuracy` | 500 | computed |

**Not fixed by this:** `/api/live`, `/api/standings`, `/api/top` and `/api/search`
are empty because their upstream (ESPN) is unreachable, not because the
database is missing. Those are a separate data-source fix.

---

## Rollback

```bash
pg_ctl -D $PREFIX/var/lib/postgresql stop
dropdb app_db
```

The repo is unaffected — `.env` is gitignored.
