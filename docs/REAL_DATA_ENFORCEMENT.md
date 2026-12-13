# Real-data enforcement & performance pass — what changed and what was measured

Scope: the build task *"Oracle Performance Fix & Real Data Enforcement (No
Synthetic, No Fake)"*. Constitution rules applied: §4 *Never fake it*, the
3000 ms external-call ceiling, the "no new features" constraint.

> Historical snapshot: the findings below describe the implementation at the time of this performance pass. The current canonical match-stat registry has 14 handlers; FBref and TheSportsDB stats normalizers are deregistered, while TheSportsDB's separate fixture/profile/crest consumers remain. See [`SOURCE_COVERAGE_MATRIX.md`](./SOURCE_COVERAGE_MATRIX.md) for current source scope and precedence.

> Current canonical-oracle timeout note: StrikerAPI and PitchAPI pre-match historical-average adapters may each use up to a 10,000 ms aggregate budget so their bounded multi-request fan-outs can complete. Each individual HTTP request remains capped at 3,000 ms; other adapters retain the standard 3,000 ms aggregate budget. These history budgets do not change the historical legacy-aggregator measurement below.

**Verdict on the brief's premises:** most of Step 2's targets were real. Two
were not as described and are called out explicitly below (the xG proxy, and
Step 3.1's `runOracleAllModesWithStandings`).

---

## 1. Fabricated data removed

| # | Where | What it was | Now |
|---|-------|-------------|-----|
| 1 | `engine/markets.ts` `MarketEngine.add()` | 8 "agents" = the real probability + `(rng() − 0.5) × 0.05` seeded jitter; disagreement index = CV of those copies; `hit` = trimmed mean of the copies | **Deleted.** No RNG in the engine at all. Probability is the model's own value. |
| 2 | `engine/markets.ts` ctor | `effN = 45 + completeness × 0.9` — a sample size invented from the completeness score | **Deleted.** `evidenceConfidence(p, n, coverage)` uses the **real** match count (`evidenceSamples`) and real input coverage (`evidenceCoverage`). With no sample size the interval collapses to the point estimate instead of inventing precision. |
| 3 | `engine/markets.ts` grade gates | `di`/`ciWidth` thresholds tuned against the jitter | Same letters, now driven by the real standard error `sqrt(p(1−p)/n)` and the real Wilson width. |
| 4 | `engine/oracle.ts` `runOracle` | Goal λ scaled by `seed(fixture.id, 1..8)` × 0.36; corners/cards/shots/SOT each by their own seed; throw-ins `35 + seed(...) × 15` | **Deleted.** Goal λ = reported xG → real last-5 goals averages → league baseline, and the baseline case is flagged `FORM INSUFFICIENT`. Corners/cards/shots/SOT/fouls come from real canonical stats when a source answered, else the league anchor. |
| 5 | `engine/oracle.ts` `mkMarket` | CI width `0.07 × (1 − |p − 0.5| × 1.5)`, `mqs` a closed-form function of `p`, `di` = 0.03 or 0.08 | Placeholder = point estimate; `runOracle` replaces CI/SE/MQS with `evidenceConfidence()` on the real enrichment sample count. |
| 6 | `engine/oracle.ts` `runOracle` | Hardcoded `0.62` / `0.60` / `0.58` hit rates on player-props, goal-kicks and throw-ins markets | Poisson on the real λ; the throw-ins market is **not published** when no source reported throw-ins (no baseline existed to justify it). |
| 7 | `engine/oracle.ts` `runOracle` | `First Corner Team` probability `max(homeWin × 1.1, awayWin × 1.1, 0.52)` — could exceed 1 | Corner-share split of the Poisson corner λ, clamped to (0.05, 0.95). |
| 8 | `engine/realLambdas.ts` `resolveRealXg` | Layer 3: "shot-based xG proxy" `(shots − SOT) × 0.05 + SOT × 0.30` | **Deleted** (see §5 — this one is a judgement call, not a bug). No feed xG ⇒ `null`. |
| 9 | `engine/engine.ts` `runEngineFromReal` | `refereeName: "Assigned near kickoff"`, `weatherForecast: "Live venue conditions applied at kickoff"`, `keyInjuryFlags: [prose]` | Only the referee the feed named (`statusDetail` "Referee: …"), `"No weather feed integrated"`, `[]`. |
| 10 | `app/api/match/route.ts` | `finiteLambda(x, 1.35 | 1.15)` Monte Carlo defaults; 1X2 fallbacks `0.33/0.33/0.34`; scoreline placeholder `"1-1"` | `null` → the Monte-Carlo tile and the banner simply do not render. No default λ is ever simulated. |
| 11 | `app/_components/MatchDetail.tsx` | `scoreline = "1-1"` placeholder when no Correct Score market had mass | `null` → tile hidden. |

`Math.random()` was already absent from the engine (only `httpClient` backoff
and a VA run id); the fabrication was deterministic seeded noise, which is why
it survived review. A static guard test now fails if any engine file
reintroduces it.

## 2. Performance

| Change | File | Effect |
|--------|------|--------|
| Per-source budget 12 000 ms → **3 000 ms** (constitution ceiling) | `data/aggregator.ts:107` | Worst case for a source drops 4×. |
| Serial `for … of priority` → **priority-batched `Promise.all`** | `data/aggregator.ts` `fetchWithTrace` | Same-level sources that cannot shadow each other run concurrently; merge order and first-wins semantics are unchanged (a source that *could* shadow a later one stays in a later level). Levels are attempted in order and the walk stops as soon as the payload is complete. |
| 4× market build → **1× per fixture** | `engine/engine.ts` `buildMarketsOnce` | The four ranking modes share one deterministic 285-market build (keyed on match + λ + evidence). |
| 4 modes sequential → **`Promise.all`** | `app/api/match/route.ts` | The `RANKING_MODE` env mutation is gone (it was a data race once the modes run concurrently); the mode travels as an argument. |
| Aggregator walk deduplicated | `engine/engine.ts` `fetchStatsOnce`, `meshProfileOnce` | Concurrent modes share one in-flight walk instead of starting four. |
| `Promise.race(…, 4s)` removed | `engine/engine.ts` | The abandoned walk kept running in the background (sockets + provider quota); the walk is now bounded by the 3 s per-source ceiling and its parallel levels. |
| `injuriesHome`/`injuriesAway` out of `DATA_FIELDS` | `engine/oracle.ts:1215` | Only the keyed API-Football source ever fills them, so `isComplete` was never true and **every** fixture swept all 7 live sources. |
| In-memory mesh cache without `DATABASE_URL` | `engine/dataMesh.ts` | DB-less deployments (Termux) get the same 6-hour reuse; previously the mesh path returned `null` immediately. |
| One transaction for all writes | `app/api/match/route.ts` `persistBatch` | Was up to 4 × (performance row + N value bets + prediction) sequential inserts; now 3 statements in one transaction. |
| `export const maxDuration = 60` | `app/api/match/route.ts` | Was absent. |

### Measured (local, sandbox CPU, no network)

| Measurement | Result |
|---|---|
| One 285-market build | **6.0 ms** |
| Engine, single mode (mesh fast path) | **23 ms** |
| Engine, 4 modes **sequential** (old route shape) | **80 ms** |
| Engine, 4 modes **parallel** (new route shape) | **28 ms** |

So the *CPU* was never the problem — 80 ms of a multi-second request. The cost
was network, and the network changes above (3 s ceiling, parallel levels, one
walk shared by four modes, no abandoned races) are what move the p95.

**Unverified:** "open a match in < 5 s". Every provider is unreachable from
this sandbox (`site.api.espn.com`, `thesportsdb.com`, `api.openligadb.de`,
`api-football-v1.rapidapi.com` → HTTP 000), so an end-to-end timing cannot be
produced here. The claim I can support is the CPU figures above plus the
bounded worst case: 3 s per source level, levels in parallel, one walk per
fixture.

## 3. Empty state over fallback

- Aggregator returns `null` when no source contributed a field and the log now
  reads `→ NO DATA (null)` (it used to say `→ SYNTHETIC BASELINE`, naming a
  baseline that was never produced).
- `buildRealLambdas` sets `formInsufficient` when fewer than 3 real form games
  exist and records it in the notes; `runEngineFromReal` caps the completeness
  score below the rejection gate (< 45) in that case, so those markets are
  rejected rather than presented as a read on the two teams.
- Monte Carlo / banner: missing λ ⇒ nothing rendered (see §1 rows 10–11).

## 4. Constitution points worth restating

- `MARKET_BLEND_CONFIG.enabled` untouched (still `false`).
- `xgLambdaWeight`, `TOP_4`, `CHAOS`, `matchweek.ts`, `espn.ts`: untouched.
- No new user-facing feature; the only UI change is that tiles with no real
  data are now hidden instead of showing a placeholder.

## 5. Where I did not follow the brief, and why

1. **Step 3.1 is mis-wired.** It asks to remove the 4× multiplier "inherent in
   `runOracleAllModesWithStandings`". `/api/match` never calls that function —
   it calls `runEngineForMode → runEngineFromRealWithProfiles`.
   `runOracleAllModesWithStandings` is the cron/backfill path. Editing it would
   have changed nothing on the match page, so the de-duplication was done where
   the multiplier actually is (§2).
2. **The xG "proxy" is not invented data.** It was a documented, labelled
   estimate computed from *real* shots and SOT (the standard academic proxy),
   tagged `xgSource: "proxy"`. It is still a model estimate rather than a
   reported number, so the brief's "no proxy" instruction is implemented — but
   this is a behaviour change, not a bug fix: matches without reported xG lose a
   grounding layer and their goal λ now comes from form/anchors alone. That is
   visible in the notes as `xG source … anchor`.
3. **League anchors are kept.** `statisticalAnchors.ts` holds observed long-run
   league averages, not per-fixture fabrication. They are now the *declared*
   last resort (and flagged when used), not a per-fixture randomised value.
4. **`app/api/oracle/route.ts` (the hash simulator) is left alone.** It is
   already labelled `isSimulation` / `simulationOnly`, is rate-limited, and
   writes nothing; it exists for historical comparison. Removing it is a
   product decision, not a data-integrity fix.

## 6. Tests

- `src/lib/engine/noSynthetic.test.ts` (new, 14 tests): no-RNG determinism,
  interval collapse without `n`, interval sharpening with real `n`, MQS driven
  by real coverage, no xG proxy, form-insufficiency flag, and static guards
  (`seededRng`/`hashString`/`effN`/`Math.random`/`"proxy"` absent).
- `src/lib/data/aggregator.test.ts`: parallel-level concurrency, ordered levels
  for overlapping capabilities, 3000 ms default ceiling, `NO DATA` log.
- Two comments that described the removed ensemble (`engine.test.ts`,
  `markets.dixonColes.test.ts`) and one assertion that named `SYNTHETIC`
  (`sources/diagnostics.test.ts`) were corrected rather than left stale.

`npx tsc --noEmit` clean; `vitest run` 1049/1049 passing.
