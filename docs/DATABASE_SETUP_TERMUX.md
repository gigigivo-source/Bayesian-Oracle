# Database Setup — Termux (Android)

**Why this is required:** database access is lazy, so the app can build without
`DATABASE_URL`, but database-backed routes and `/api/health` cannot become ready
until PostgreSQL is reachable and the required schema is present. This guide
sets up the local Termux database.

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

## 6. Create and migrate the tables

The current schema lives in `src/db/schema.ts` (**24 tables**) and the versioned
SQL history is in `drizzle/`. The Drizzle CLI reads `DATABASE_URL` from the
shell/host environment first, then `.env.local`, then `.env`; credentials are
not stored in the Drizzle config. For non-loopback hosts (including Neon), both
the app and CLI enforce verified TLS (`sslmode=verify-full`) and reject
explicitly insecure TLS settings.

For a brand-new local development database, the interactive schema push is a
quick setup option:

```bash
npm run db:push
```

Review every proposed change before confirming. For environments managed through
the versioned migration history, generate and review migrations, then apply
pending ones with:

```bash
npm run db:generate
npm run db:migrate
```

Do not use `db:push` as an automatic production repair. `db:migrate` uses
Drizzle's migration journal; only run it against a database whose recorded
migration history matches the SQL already applied. In particular,
`drizzle/0001_add_ranking_mode.sql` and
`drizzle/0011_immutable_ranking_forecast_snapshots.sql` are historical,
non-idempotent migrations—do not rerun them manually to repair an existing
installation. The live Neon `ranking_mode` repair is an operational change,
not a reason to replay those migrations. Back up existing databases and inspect
migration state before applying any pending SQL.

`drizzle/0013_repair_slip_provenance_columns.sql` is a separate idempotent
repair for saved-slip and value-bet provenance columns; its Termux command is
documented in `docs/LEGACY_SLIP_RECOVERY.md`.

### Verify

```bash
psql app_db -c "\dt"
```

The current application schema declares 24 tables. Check the database's
actual table count and the columns required by ranking capture with:

```bash
psql app_db -c "SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE';"
psql app_db -c "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name IN ('ranking_mode', 'forecast_snapshot_id') ORDER BY table_name, column_name;"
```

---

## 7. Optimise the connection pool for a phone (recommended)

The pool is bounded (maximum 5 connections by default). If you want a smaller
pool and a shorter connection wait on a phone, set these optional values in
`.env`:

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
# 1. Database connectivity and required schema readiness
curl -i http://localhost:3000/api/health
# expect HTTP 200 and {"ok":true}
# HTTP 503 / {"ok":false} means PostgreSQL is unreachable or a required column is missing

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

If `/api/health` returns HTTP 503, either PostgreSQL cannot be reached or the
ranking/snapshot schema is incomplete. Check, in this order:

1. `pg_isready` → is the server up?
2. Confirm `DATABASE_URL` is set in the app process (or `.env` is at the repo
   root and named exactly `.env`, not `.env.txt`). Do not paste the URL into
   public logs or support messages.
3. Run the column query from the Verify section and compare with the required
   `ranking_mode` and `forecast_snapshot_id` columns in `src/db/schema.ts`.
4. `pg_ctl -D $PREFIX/var/lib/postgresql status`

---

## 9. What this unlocks

| Feature | Before | After |
|---|---|---|
| `/api/health` | connectivity-only ping | 200 when DB + required schema are ready; otherwise 503 |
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
