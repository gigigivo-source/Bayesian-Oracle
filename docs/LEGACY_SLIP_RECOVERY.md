# Legacy accumulator provenance recovery

This is a one-off, audit-first utility for historical accumulator slips. It is
**read-only by default**. It never rewrites settlement `status`, picks, odds,
stake, or performance records. With `--apply`, the only column it may change is
`saved_slips.tracking_key`, and only for a row that passes every check below.

## Recovery gate

The utility only considers the historical server-generated key shape:

```text
accumulator:<UTC-day>:<A|B|C|D>:<highhit|value>:<accumulator-name>
```

Current `book-v1` and `daily-value:` markers are not migration candidates.
They are left untouched and logged as already verified only when their stored
leg provenance passes the API's common-bookmaker check; otherwise they are
logged as unverified. Manual rows without the historical key are also logged
as unverified, even if their JSON claims to contain a bookmaker price.

Every leg must retain a valid fixture and market identity, matching ranking
mode, a valid direct decimal bookmaker quote (`oddsSource: "book"`), a named
non-aggregate bookmaker, and a consistent `odds`/`bookOdds` value. All legs
must name the same bookmaker; duplicate fixtures, unsupported Double Chance
markets, missing quote fields, and inconsistent combined odds/probability are
rejected. The historical key, saved name, row date, status, and prematch
evidence must also agree. The utility checks the actual `saved_slips` columns
before reading rows. If the legacy DB has no `is_pre_match` column, it does not
alter the schema or fail: it uses the exact server-generated accumulator key
plus a check that every leg date is on or after the key's UTC day, and logs
that fallback as `server_key_and_fixture_dates`. If the column exists, its
value must be `true`.

For pending or lost rows, the saved combined price must equal the product of
leg quotes (within the same two-decimal rounding tolerance used by settlement).
Settled wins/voids are eligible only when an immutable
`accumulator_performance` audit exists and agrees with the stored legs,
outcomes, effective odds, stake, return, and P&L. If that audit table is absent,
those settled rows fail closed. The tool does not change settlement state.

Each rejected row stays untouched and is logged with classification
`unverified` and a reason. The slips API derives `priceProvenance` from the
tracking key and quote lineage; it will continue to report those rejected rows
as `Unverified`. `saved_slips.status` is not the provenance field.

## Termux: run safely

Run from the repository root, with `.env.local` or `.env` containing the
correct `DATABASE_URL`. The script reads those files itself and never prints
the URL. Ensure the checkout has the utility and its dependencies installed
before running it.

First run a dry run and keep its JSONL log:

```bash
cd ~/Bayesian-Oracle
DRY_LOG="$HOME/legacy-slip-recovery-dry-run-$(date -u +%Y%m%dT%H%M%SZ).jsonl"
npm run slips:recover:legacy -- --dry-run --log-file "$DRY_LOG"
grep '"event":"summary"' "$DRY_LOG"
grep '"classification":"recoverable"' "$DRY_LOG" || true
grep '"classification":"unverified"' "$DRY_LOG" || true
```

Review the per-row output and back up the database before applying anything.
When the dry-run results are expected, apply the same deterministic checks and
save a separate log:

```bash
APPLY_LOG="$HOME/legacy-slip-recovery-apply-$(date -u +%Y%m%dT%H%M%SZ).jsonl"
npm run slips:recover:legacy -- --apply --log-file "$APPLY_LOG"
grep '"event":"summary"' "$APPLY_LOG"
```

`--apply` is the only write mode; omit it or pass `--dry-run` for read-only
inspection. The log files use exclusive creation, so an existing path is not
overwritten. Re-running is safe: recovered rows receive a deterministic,
ID-scoped `book-v1:legacy-recovered:` marker and are not considered legacy
candidates on a later run.
