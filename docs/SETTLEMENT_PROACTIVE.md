# Proactive settlement

The proactive path is additive to the existing `/api/cron/settle` reconciliation sweep. It does not run the manual `force=true` backlog sweep and does not create or recalculate immutable pre-match forecasts.

## Arrival and worker

Shared ESPN scoreboard normalization plus provider-backed fixture, top-feed, results, and live routes observe only fixtures with `state: "post"` and two valid scores. They deduplicate event IDs, schedule the existing scoped `ensureSettled` after the response, and keep a bounded fallback queue.

Production Next.js instrumentation starts one singleton worker unless `SETTLEMENT_WORKER_ENABLED=0`. For a Termux long-lived process, run:

```bash
SETTLEMENT_WORKER_ENABLED=1 npm run settlement:worker
```

The worker uses a Postgres advisory lock, a recursive non-overlapping timer, bounded event batches, per-event cooldowns, and per-provider serialization/backoff. It calls the same scoped `ensureSettled` entry point for confirmed final matches. The normal two-hour cron remains the final reconciliation guarantee.

Optional settings are documented in `.env.example`:

- `SETTLEMENT_WORKER_INTERVAL_MS` (default 30000)
- `SETTLEMENT_WORKER_BATCH_SIZE` (default 5, maximum 20)
- `SETTLEMENT_WORKER_TICK_BUDGET_MS` (default 20000)
- `SETTLEMENT_PROVIDER_MIN_INTERVAL_MS`, `SETTLEMENT_PROVIDER_BASE_BACKOFF_MS`, and `SETTLEMENT_PROVIDER_MAX_BACKOFF_MS`
- `SETTLEMENT_PROACTIVE_ENABLED=0` disables arrival scheduling; `SETTLEMENT_WORKER_ENABLED=0` disables the production worker.

## Early grading safety

`src/lib/settlement/early.ts` is a pure proof grader. It only handles provider-confirmed in-play scores and only emits HIT/MISS when every possible remaining score gives the same result. Initial eligibility is limited to registered total/team goal O/U lines, BTTS, clean sheets, and explicitly registered team-to-score markets. Equality, unknown registry ids, halftime/consecutive-goals markets, exact scores, 1X2/double chance, and stats-backed markets stay pending.

`src/lib/settlement/earlySettlement.ts` updates only `performance_log` mutable detail/tallies with a whole-snapshot CAS guard. It never writes final-score columns, `actualResultStatus`, row outcome, or `ranking_forecast_snapshots`. Early proof metadata lives inside the existing `top10_detail` JSON; no migration is required. The final cron can attach final-result provenance and reconcile remaining picks. Zero-pending rows with proofs still awaiting `settledBy` are selected again; that early-only path reuses stored picks and does not rerun Oracle or `evaluateFinishedMatch`.

## Verification UI

`GET /api/match/verification?eventId=...&rankingMode=B` is a read-only, app-authenticated endpoint. It returns stored HIT/MISS/pending counts and whether any outcome is provisional. The MatchDetail Post-Match Verification button loads this endpoint on demand and renders loading, success, provisional, and explicit error states. It never sends a cron or app secret from the browser.

## Manual backlog

No manual sweep, `force=true`, backfill, or historical rewrite is part of this rollout. The existing authenticated cron remains the final reconciliation path.
