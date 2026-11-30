# Gigi Givo — Functional Defect Report

**Method:** traced each feature end to end — UI → API → logic → data → UI. Read the calculation code, executed every endpoint with real parameters, and verified the arithmetic by hand where the code claimed a number.

**Not** a status-code audit. Every finding below is about whether the logic produces a correct answer.

---

## Summary

| Feature | 1. Logic works? | 2. Math correct? | 3. Silent failures? |
|---|---|---|---|
| Arbitrage | **NO** | **NO — fundamentally invalid** | **YES** |
| Value Bets (no bookmaker odds) | **NO** | **NO — circular** | **YES** |
| Accumulator builder | Partial | **NO — mislabelled tiers** | **YES** |
| Slip saving / bankroll / verification | **NO** | Yes (where reachable) | **YES** |
| Search | Logic yes, data **NO** | n/a | **YES** |
| Performance / stats | **NO** | Not reached | **YES** |
| Correct-score backtest | **NO** | **NO — divides by zero set** | **YES** |
| Standings | **NO** | Not reached | **YES** |
| Live, Daily Picks, Predictions | **NO** | Not reached | **YES** |
| Tennis | **NO** | Not reached | Reports honestly |
| Charts | Yes | Yes | No |

---

# CRITICAL

## C1 — Arbitrage is mathematically invalid and shows 9,000 fake "guaranteed profit" bets

**This is the most serious defect in the app.** I executed `/api/arbitrage` and got **9,000 qualifying arbitrages**, every one tagged `Synthetic`, every one displayed with a green **"Guaranteed Return £206.50"**.

### The logic error

`evaluateArbitrageSelection` (route.ts:304-310) computes:

```js
const totalImplied = odds.reduce((sum, o) => sum + 1 / o, 0);
if (totalImplied >= 1) return null;           // ← the flaw
```

This treats **one selection in each of N different matches** as if it were **all outcomes of one market**. For a real 1X2 arbitrage you dutch Home + Draw + Away in the *same* match; `Σ(1/odds) < 1` then guarantees profit because exactly one of the three must win.

Here the legs are **disjoint events in different matches**:

> Union Berlin v Hamburger SV — **Draw** @ 4.13
> Schalke 04 v Dortmund — **Draw** @ 4.13
> Total stake £100 (£50 each). Claimed guaranteed return £206.50, profit +106.5%.

**Only one branch of nine pays anything** — both draws. If either match isn't a draw, the whole £100 is gone.

### The real arithmetic

```
P(both draws)   = 1/4.13 × 1/4.13 = 0.0586  (5.9%)
Payoff if won   = £50 × 4.13      = £206.50
Expected return = 0.0586 × £206.50 = £12.11 on £100 staked
Expected value  = −87.9%
```

The UI advertises **+106.5% guaranteed**. The true figure is **−87.9% expected**. The sign and the claim are both wrong.

### Scale of the false signal

- **9,000 of 9,000** candidate combinations "passed" the 1% floor — a 100% pass rate, which alone indicates the filter is broken.
- 9,000 = 1,000 match pairs × 9 outcome-selections, so *every* pair produced 9 "arbitrages".
- `dataQuality: "Synthetic"` on all 9,000; odds come from `"League anchor (Poisson)"` — not a bookmaker.
- Both legs of every German pair priced **identically at 4.13**, because the synthetic generator emits one number per league.

Even with *real* odds this formula would be wrong. The concept itself — "guaranteed profit across different matches" — is not arbitrage. There is no bet shape here that cannot lose.

**Verdict: 1. No · 2. No · 3. Yes.**

---

## C2 — Value bets are circular: the "market odds" are generated from the model's own prediction

`findValueBets` (`src/lib/engine/value.ts:155-172`) falls back to a **synthetic fair-market line** when no bookmaker moneyline exists:

```js
const marketBelief = 0.5 + (m.hitRate - 0.5) * 0.88;
```

The model's own `hitRate` is compressed toward 0.5, declared to be "the market", and then compared against the same model's probability. **Value is not measured; it is manufactured from the confidence input.**

### Verified numerically

| hitRate | ciLower | "market belief" | passes ≥3%? | "edge" |
|---|---|---|---|---|
| 0.95 | 0.94 | 0.896 | ✅ | +4.40% |
| 0.90 | 0.89 | 0.852 | ✅ | +3.80% |
| 0.85 | 0.84 | 0.808 | ✅ | +3.20% |
| 0.80 | 0.79 | 0.764 | ❌ | +2.60% |
| 0.75 | 0.74 | 0.720 | ❌ | +2.00% |

**Every pick with hitRate ≥ ~0.83 automatically clears the "≥3% edge" filter.** The filter does not select for value; it selects for **model confidence**. A model that is uniformly overconfident would produce an unlimited supply of "value bets" with zero market disagreement.

Because bookmaker odds are unavailable (ESPN ML feed dead), essentially every advertised value bet comes from this synthetic path. Each is labelled `provider: "Fair Market Model"` — presented as a market, but no market was consulted.

**Verdict: 1. No · 2. No · 3. Yes.**

---

## C3 — 28 API routes require Postgres; there is no database configured

`.env` does not exist (only `.env.example`). `src/db/index.ts` throws `"DATABASE_URL is required"` on first query.

`/api/health` → **HTTP 500 `{"ok": false}`**.

| Route | Result |
|---|---|
| `/api/slips` | 500 `{"error":"Database request failed"}` |
| `/api/value-bets` | 500 `{"error":"Failed"}` |
| `/api/accuracy` | 500 `{"error":"Failed to compute accuracy"}` |
| `/api/performance` | 200, all-zero shell |
| `/api/performance/leagues` | `{"ok":false,"error":"Failed to compute league performance"}` |
| `/api/performance/modes` | `{"ok":false,"error":"Unable to load ranking mode performance."}` |
| `/api/bankroll` | 200, all-zero shell |

Everything that persists — saving a slip, placing a bet, verification, settlement, bankroll, the whole performance record — is non-functional. Verified locally; if `DATABASE_URL` is set in Termux this changes, so **confirm this first**.

**Verdict: 1. No · 2. n/a · 3. Yes** — three routes label a missing database `"Failed"`, which is indistinguishable from a transient error.

---

## C4 — Accumulator tiers are mislabelled and can silently contain fewer legs

In `/api/accumulator`, `buildAcca` claims a leg count and enforces `Math.min(legs, 2)`:

```js
if (candidates.length < Math.min(legs, 2)) return null;   // line 244
...
legs: candidates.length,                                   // reports ACTUAL count
```

The caller's only guard is `a.picks.length >= 2` (lines 154, 170). So a **"Mega 6-Fold"** can be emitted and rendered with **2 legs** and still be called a 6-Fold. The name is never reconciled with `picks.length`.

Second bug in the same function — **the "combined odds" are not market odds**:

```js
bookOdds: val?.bookDecimalOdds ?? m.fairOddsWorst,   // line 126
```

When no bookmaker price exists (the normal case here), `bookOdds` falls back to **the model's own fair odds**. The accumulator then multiplies those and presents the product as the slip's odds. Multiplying a model's fair prices produces a number with no relation to any bookmaker — it is the model's opinion of itself, compounded. Every "odds 24.00" figure in the accumulator UI is therefore synthetic.

**Verdict: 1. Partial · 2. No · 3. Yes.**

---

## C5 — Correct-score backtest returns a full comparison table built on zero matches

`/api/correct-score/backtest` returned **HTTP 200 in 140.6 seconds** with:

```json
"message": "No Premier League matches available for backtesting."
"matches": [], "byLeague": []
```

…alongside a complete `overall` / `baseline` / `comparison` payload:

```json
"overall":  { "matchesTested": 0, "top1Accuracy": 0, "top3Accuracy": 0, ... }
"baseline": { "matchesTested": 0, "top1Accuracy": 0, ... }
"comparison": [ {"metric":"top1Accuracy","baseline":0,"supercomputer":0,"delta":0} , ... 7 rows ]
```

Two defects:

1. **Zero-data results are emitted as results.** Every accuracy field is `0`, every `delta` is `0`, `improved: false` throughout. A consumer that ignores `matchesTested` renders "0% accuracy" as a measured finding. This is precisely the hardcoded-null-data pattern you asked me to flag — the statistics objects are constructed unconditionally and the empty case is only signalled by a `message` string.
2. **140 seconds to produce nothing.** The scan walks the full historical archive, finds no matches, and still returns a 200. Any client has long since timed out.

**Verdict: 1. No · 2. n/a (nothing computed) · 3. Yes.**

---

## C6 — Search returns zero for every query, including "Arsenal"

`/api/search?q=Arsenal` → `{"results":[],"cached":true,"total":0}`.

The **filter logic is correct** — verified at route.ts:76-79, it does a proper case-insensitive `.includes()` over home name, away name, short names and league name. The failure is upstream: `getFixtureCache()` populates its cache exclusively from `fetchScoreboard()` across 43 ESPN leagues, each wrapped in `.catch(() => [])`. Every league fails, the cache is empty, and every search returns nothing.

**Verdict: 1. No (data) · 2. Yes (filter is right) · 3. Yes** — `cached: true` on an empty result reads as a legitimate empty answer.

---

## C7 — Arbitrage caches a total failure as a valid hour-long result

When the fixture feed times out, `route.ts:619` stores the **empty** response in cache for 60 minutes:

```js
if (fixtures === null) {
  partial = true;
  cache.set(cacheKey, { data: body, timestamp: Date.now() });
  return Response.json(body, ...);      // matchesFetched: 0, qualifyingArbitrages: []
}
```

Observed live: first call returned `matchesFetched: 0, cache.hit: true` — a cached failure. A unique cache key immediately returned **58 matches**. So the arbitrage board can be blank for an hour because of one transient timeout, and nothing in the response distinguishes "no arbitrage exists" from "the scan never ran". `?refresh=true` does *not* bypass this: `getCacheKey` deletes `refresh` before hashing, so the poisoned entry is hit regardless.

---

# MAJOR

## M1 — Live, Daily Picks, Predictions: all empty from the dead ESPN feed
`/api/live` → **502**. `/api/daily-picks` → `totalMatches: 0`. `/api/predictions` → `[]`. `/api/accumulator` → `"Not enough upcoming matches"` while `/api/fixtures` concurrently serves **84-132 upcoming fixtures** from openfootball. The message blames a shortage that does not exist.

## M2 — Standings empty for every league, with a false explanation
`/api/standings?league=eng.1` → `entries: []` plus *"The season may not have started or standings are not published for this competition."* The season has started — the app serves MW11 results. Standings were never fetched.

## M3 — Tennis is entirely down
`/api/tennis/predictions` → **503** `"Tennis data unavailable — missing Elo or historical data."` All three historical mirrors failed (`network-error` on Kadantte/tennis_atp, Aneeshers/tennis-sackmann-archive, nachotropico-maker/…). At least this one **reports honestly** — the only feature in the report that does.

## M4 — `/api/backtest` is POST-only; GET returns 405
Correct and intentional if the UI POSTs. Recording it because a GET probe looks like a broken feature.

## M5 — `alwaysSave = save || true` — dead condition
`/api/accumulator:186`. The `save` query parameter is parsed, threaded through, and then discarded. Every scan writes to the database unconditionally. Since the DB is absent (C3), this is a per-request failing write inside a `catch {}` — it fails silently on every accumulator call.

---

# MINOR

| # | Finding | Detail |
|---|---|---|
| m1 | `mockForGrace` in `va/settlement.ts:122` | Constructs a fake `0-0 MatchResult`. **I checked: it never leaks.** `statsGraceElapsed` reads only `date`/`kickoffAt`, never the score. Safe, but the name and shape invite a future bug. |
| m2 | 16 empty `.catch(() => {})` blocks | Confirmed in `page.tsx` (×11), `MatchDetail.tsx`, and `va/performScan.ts` (×3). Every one turns a failure into a silent empty state. `alwaysSave` above is one consequence. |
| m3 | `/api/health` returns `{ok:false}` only | No component breakdown. A DB outage and a dead feed are indistinguishable to any monitor. |
| m4 | Accumulator `catch { /* skip fixture */ }` | Silently drops a fixture on engine error; the slate quietly gets smaller. |

---

## Corrections to my previous audit

Two claims from the last report do not survive this one, and I'd rather say so than leave them standing:

1. **"Charts render empty"** — I checked. `charts.tsx` has correct `values.length === 0` and `points.length === 0` guards at lines 35 and 178, plus proper min/max scaling. **The charts are not broken**; they correctly render nothing because `/api/performance` returns zeros from the missing DB.
2. **"Filters do nothing"** — they do work. `performance/leagues/page.tsx:65` sends `?days=${d}&sortBy=${sort}&limit=100` and the API reads them. The filters are correct; the data behind them is not.

---

## The three things to fix, in order

1. **Delete or rewrite arbitrage (C1).** It is not an arb, it cannot be made into one by fixing the formula, and it currently tells the user a −88% bet is +106% guaranteed. This is the only defect that can cost real money on a false mathematical claim.
2. **Disable the synthetic value path (C2)** or label every synthetic bet as model confidence with no market reference. Today "edge" is confidence rebranded.
3. **Set `DATABASE_URL` (C3).** Restores slips, bankroll, verification, settlement, performance, and health in one move — and converts six 500s into working features.

Search (C6), standings (M2) and the accumulator (C4) all come down to the same dead ESPN dependency that the last report identified; openfootball already serves the fixtures they need.
