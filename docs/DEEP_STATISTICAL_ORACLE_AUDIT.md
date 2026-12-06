# Deep Statistical Oracle — six-pillar functional audit

**Audit date:** 2026-12-05

**Branch/PR:** `arena/ad9bc18e-bayesian-oracle` / [PR #275](https://github.com/gigigivo-source/Bayesian-Oracle/pull/275)

This audit ties each pillar to executable code and a regression test. Source capability means a normalizer *can* provide a field; it is not a claim that every provider returns that field for every match.

## 1. Source activation status

`SOURCE_HANDLERS` registers all twelve handlers, in precedence order: **SportScore, API-Football, OpenFootAPI, StatsBomb, datafc, worldcup2026, FBref, TheSportsDB, Understat, OpenLigaDB, Highlightly, GitHubDatasets**. GitHubDatasets is an active historical fallback using a verified season-specific GitHub Contents API path; it is gated to completed Big-Five fixtures in published seasons. FBref is limited to mapped competitions; pre-match requests use season-to-date corner/card averages only, while match-level fields require a report. Understat covers all mapped Big-Five leagues including `ger.1` → `Bundesliga`; pre-match requests use only completed season rows strictly before kickoff to calculate team xG/goals averages, while post-match requests retain event xG/shots. The registry is at [`sources/index.ts`](../src/lib/data/sources/index.ts); the 12-slot default order and keyed-source environment requirements are at [`aggregator.ts`](../src/lib/data/aggregator.ts).

Runtime applicability is fixture-specific. StatsBomb requires completed supported-league matches; Understat supports mapped Big-Five `pre` and `post` states with separate point-in-time/history and match-event normalizers. OpenLigaDB is restricted to mapped German leagues, worldcup2026 is World-Cup-only, and API-key/self-hosted sources are gated by their configured environment variables. The regression suite asserts the 12-source registry and scope gates, including Understat's Bundesliga pre-match path and fail-soft continuation after an FBref WAF response. The compact ten-stat capability view is in [`SOURCE_COVERAGE_MATRIX.md`](./SOURCE_COVERAGE_MATRIX.md#top-10-core-match-stat-coverage).

## 2. Aggregator fallback chain — partial success does not stop the walk

The live walk is the priority-batched loop at [`aggregator.ts:859-961`](../src/lib/data/aggregator.ts#L859-L961). Gate failures and source errors `continue`; successful payloads merge per field; after a partial merge there is no return or break. The only live-walk `break` is guarded by `isComplete(stats)`—every canonical slot is filled. Separately, a fresh cache may return immediately only when no currently eligible source can fill a missing field (`aggregator.ts:813-837`).

The deterministic fallback regression at [`aggregator.fallback-provenance.test.ts:14-54`](../src/lib/data/aggregator.fallback-provenance.test.ts#L14-L54) forces a two-handler walk: SportScore returns only shots (14/9); API-Football returns conflicting shots (17/12) plus corners (8/5). The final trace keeps the first source's shots, fills only the missing corners from the second, records both attempts, and attributes each field to its actual contributor. This is a **mock-handler integration proof**, not a claim that a live SportScore→API-Football request was observed in this audit.

## 3. Engine graceful degradation — reported xG first, historical form when absent

`resolveRealXg()` takes reported xG from the summary, canonical stats, or enrichment without converting shots into xG (`realLambdas.ts:116-179`). In `buildRealLambdas()`, if a side's xG is absent, the goal rate uses observed form only when both teams have at least three valid games: home GF + away GA for the home rate, away GF + home GA for the away rate. The resulting status and provider are explicit (`realLambdas.ts:446-494`; `MIN_FORM_GAMES` is declared near the top of the same file). If form evidence is short or invalid, the lambda remains null; no league-average goal fallback is fabricated.

The test at [`realLambdas.test.ts:215-254`](../src/lib/engine/realLambdas.test.ts#L215-L254) proves the 2-game case stays unavailable, the 3+ game case derives both rates, and each input provider is retained. A second test at [`realLambdas.test.ts:256-277`](../src/lib/engine/realLambdas.test.ts#L256-L277) proves observed canonical xG is labeled with its per-field StatsBomb provenance rather than the generic `aggregator` label.

## 4. Market assembly — omit only the unsupported family

`MarketEngine.hasLambdas()` accepts only finite, non-negative inputs; `withLambdas()` records a structured `insufficient_data` omission instead of throwing (`markets.ts:366-399`). `buildAll()` gates each family independently and continues to the next (`markets.ts:838-853`). The engine then assembles and returns whatever markets did build (`engine.ts:111-141`, `224-303`).

Regression proof: [`engine.test.ts:230-248`](../src/lib/engine/engine.test.ts#L230-L248) supplies only corner evidence. It asserts 26 Corners markets are returned while the Goals, Interceptions, and Successful Dribbles groups are individually omitted. The companion all-missing case at [`engine.test.ts:211-228`](../src/lib/engine/engine.test.ts#L211-L228) confirms the match result is still returned with explicit omissions and an empty market list—never an exception or fabricated pick.

## 5. Real populated `top10` JSON

Reproduce the pinned source run with `npm run probe:statsbomb`; details and archive hashes are in [`STATSBOMB_PROBE.md`](./STATSBOMB_PROBE.md). The following excerpt is from the actual normalized StatsBomb Open Data replay for Aston Villa 0–0 Newcastle United (2016-05-07, match 3754070), not the Chelsea–Arsenal constructed-form probe:

```json
{
  "fixture": {
    "match": "Aston Villa 0-0 Newcastle United",
    "date": "2016-05-07",
    "matchId": 3754070,
    "state": "post"
  },
  "providerEvidence": {
    "priorMatchProfiles": {
      "home": { "provider": "StatsBomb", "samples": 20, "shotsMean": 10.15, "cornersMean": 4.7 },
      "away": { "provider": "StatsBomb", "samples": 20, "shotsMean": 11.35, "cornersMean": 4.15 }
    },
    "targetStats": {
      "home": { "xg": 0.02, "shots": 2, "shotsOnTarget": 0, "corners": 0 },
      "away": { "xg": 0.97, "shots": 9, "shotsOnTarget": 3, "corners": 5 }
    },
    "fieldProvenance": {
      "homeXg": "StatsBomb",
      "awayXg": "StatsBomb",
      "homeCorners": "StatsBomb",
      "awayCorners": "StatsBomb"
    }
  },
  "engine": {
    "totalMarkets": 283,
    "qualifiedMarkets": 178,
    "top10Count": 10,
    "top10": [
      { "name": "Total Goals O/U 4.5", "selection": "Under 4.5", "family": "Goals", "hitRate": 0.9965, "grade": "C" },
      { "name": "Aston Villa Goals O/U 2.5", "selection": "Under 2.5", "family": "Goals", "hitRate": 0.999, "grade": "C" },
      { "name": "Total SOT O/U 15.5", "selection": "Under 15.5", "family": "Shots on Target", "hitRate": 0.999, "grade": "C" },
      { "name": "Aston Villa Corners O/U 5.5", "selection": "Under 5.5", "family": "Corners", "hitRate": 0.9981, "grade": "C" },
      { "name": "Total Shots O/U 30.5", "selection": "Under 30.5", "family": "Shots Towards Goal", "hitRate": 0.999, "grade": "C" },
      { "name": "Aston Villa SOT O/U 6.5", "selection": "Under 6.5", "family": "Shots on Target", "hitRate": 0.999, "grade": "C" },
      { "name": "Aston Villa Shots O/U 15.5", "selection": "Under 15.5", "family": "Shots Towards Goal", "hitRate": 0.999, "grade": "C" },
      { "name": "Aston Villa Goals O/U 1.5", "selection": "Under 1.5", "family": "Goals", "hitRate": 0.999, "grade": "C" },
      { "name": "Total SOT O/U 15.0", "selection": "Under 15.0", "family": "Shots on Target", "hitRate": 0.999, "grade": "C" },
      { "name": "Total SOT O/U 14.5", "selection": "Under 14.5", "family": "Shots on Target", "hitRate": 0.999, "grade": "C" }
    ],
    "lambdaEvidence": {
      "homeGoals": { "status": "observed", "reason": "homeGoals: Observed home xG reported by StatsBomb.", "source": "StatsBomb" },
      "awayGoals": { "status": "observed", "reason": "awayGoals: Observed away xG reported by StatsBomb.", "source": "StatsBomb" }
    },
    "sourceTrace": [
      { "source": "StatsBomb", "status": "ok", "fields": 52, "detail": "Normalized StatsBomb EPL event timeline 3754070" }
    ]
  }
}
```

**Interpretation:** this `engine` block is intentionally a post-match provenance diagnostic because it uses the target event timeline, including final xG and shots; do not treat it as a clean pre-match backtest. The script also emits a separate `preMatch` block using only prior results/profiles (1 pick in this run: Total SOT Under 15.5; goal lambdas 1.10/2.20 from five prior form games per team).

## 6. `MatchDetail.tsx` null/finite formatting fixes

The vulnerable top-pick fields no longer call `.toFixed()` directly on cached market values: `fairOddsWorst`, `mqs`, and `disagreementIndex` use `formatFixed` / `formatPercentPoints` at [`MatchDetail.tsx:976-981`](../src/app/_components/MatchDetail.tsx#L976-L981). Value-bet numbers and calculated stake/return are guarded at [`MatchDetail.tsx:1085-1116`](../src/app/_components/MatchDetail.tsx#L1085-L1116); form averages use the finite-aware formatter at [`MatchDetail.tsx:1584-1603`](../src/app/_components/MatchDetail.tsx#L1584-L1603). The verification banner only renders after finite hit/evaluation counts and a finite accuracy have been checked (`MatchDetail.tsx:166-183`, with guarded uses at lines 882-895 and 1172-1194).

The exact remaining direct `.toFixed()` call sites in `MatchDetail.tsx` are guarded as follows:

- **Line 123:** ranking-factor value is clamped only after `isFiniteNumber()` succeeds; rendering requires `finiteValue !== null` (lines 108-123).
- **Line 162:** `formatProbPct()` returns early unless its input is finite (lines 160-162).
- **Lines 887 and 1185:** verification accuracy comes from `getVerificationSummary()`, which validates finite integer counts and finite derived accuracy (lines 165-183); both UI blocks require a non-null verification summary (lines 882 and 1172).
- **Line 1228:** parsed score threshold is formatted only when `isFiniteNumber(line)` is true.
- **Line 1386:** composite score is formatted only when `isFiniteNumber(top1?.compositeScore)` is true.
- **Line 1468:** the deep-stats formatter uses `isFiniteNumber(value)` before calling `.toFixed()` (lines 1466-1468).

Shared numeric formatters and the bounded `ConfidenceBar` are at [`ui.tsx:27-42`](../src/app/_components/ui.tsx#L27-L42) and [`ui.tsx:238-275`](../src/app/_components/ui.tsx#L238-L275).

The happy-dom regression at [`MatchDetail.test.tsx`](../src/app/_components/MatchDetail.test.tsx) renders a cached partial market/value-bet payload, checks the pick remains visible, verifies `Insufficient Data` and no `NaN`, and exercises the ranking-factor toggle. The `ConfidenceBar` tests in [`ui.test.tsx`](../src/app/_components/ui.test.tsx) cover NaN/Infinity and invalid interval bounds.

## Final code-fix and validation status

The requested source/fallback, evidence-gating, null/finite display, and provenance fixes are implemented in this branch. On the final working tree, `npm run typecheck` and `npm run lint` pass; the full `npm test -- --reporter=dot` suite passes **79 test files / 1,117 tests**; and `git diff --check` passes.

The StatsBomb replay was also verified from a new empty cache with `NODE_USE_SYSTEM_CA=1 STATSBOMB_PROBE_CACHE_DIR=/tmp/statsbomb-probe-cold-<run> npm run probe:statsbomb`. It fetched and checked the pinned inputs for 40 event timelines, returned a separate pre-match run with one pick, and populated the post-match diagnostic `top10` with ten picks. The post-match block uses the target match's observed event data and is diagnostic only—not a clean prediction or backtest. The audit is tracked with [PR #275](https://github.com/gigigivo-source/Bayesian-Oracle/pull/275).
