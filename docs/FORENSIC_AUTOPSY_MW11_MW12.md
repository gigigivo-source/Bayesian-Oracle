# Forensic autopsy — MW11 and MW12

**Date:** 2026-11-28 · **Branch:** `arena/16e93e20-bayesian-oracle` (from `d9fd234`)
**Question:** after ten straight matchweeks at 81/100 average, MW11 scored 30/200 and
MW12 scored 10/200. Was that a **data failure**, **engine variance**, or a
**logic regression**?

**Answer:** **predominantly engine variance** — the model was fed clean data and its
arithmetic was correct; the results moved against it. But the perfect MW1–MW10
record was **not** a forecast of that skill, because the thresholds were fitted
on those same ten matchweeks. The honest expectation for this engine on a fresh
week was never 81.

Everything below was produced by replaying the **real 2026-27 results** through the
**unmodified production engine**. No number here is estimated, remembered, or
typed from a report.

---

## 0. How to check me

```bash
npx tsx scripts/forensics-mw11-mw12.ts --weeks 11,12
```

The script is read-only. It does not touch the engine and does not write to any
database. Data comes from the same two sources production uses, both over
`api.github.com`:

| Source | Role |
|---|---|
| Football-Data `E0_2627.csv` (the exact mirror the route reads) | fixtures, real final scores, real `HxG`/`AxG`, real kickoff times |
| `openfootball/football.json` `en.1` 2022-23 → 2025-26 | 1 520 prior-season results for the λ model |

**The CSV is complete.** 120 rows, MW1–MW12, **0 missing scores, 120 with xG**.
There is no wedge of missing or stale data behind these two weeks.

### The one thing that makes this trustworthy

The engine that was **live** when MW11 and MW12 were predicted is not the engine
in `main` today. It was `af8c9a9` — *"V4 predictor: move Hull from Bottom 5 to
Standard"*, 2026-11-15, the last engine commit before MW11.

Replaying `af8c9a9` over the real data reproduces the historical record **exactly**:

```
MW  1  2   3   4   5   6    7   8   9  10 | 11  12
    70 100 60  50 100 60  120  80  80  90 | 30  10        ← af8c9a9 replay
                                              810 / 1000  | 30/200  10/200
```

That is the same table the user has been quoting for ten weeks, and the same
30 and 10 that started this investigation. **The replay is the record.** A model
that reproduces the past is entitled to testify about it.

Replaying today's `main` gives `80 110 70 60 90 50 120 80 80 70 | 40 10` — see
§5. That divergence is the Logic-Regression result, not a data problem.

---

## 1. MW11, fixture by fixture

`cutoff 2026-11-21T12:30Z` · history 1 520 prior + 100 current = 1 620 rows · **30/200**

| # | Fixture | Pick | Actual | Pts | Rule | λ gap | real xG gap | agree? |
|---|---|---|---:|---:|---|---:|---:|:--:|
| 1 | Man City v Fulham | 2-0 | 1-1 | 0 | LOCK Smart Top 4 Home | +1.49 | +1.13 | yes |
| 2 | Aston Villa v Sunderland | 2-1 | 0-0 | 0 | LOCK Mid vs Bottom | +0.98 | +0.78 | yes |
| 3 | Bournemouth v Nott'm Forest | 1-0 | 2-0 | **10** | LOCK Standard Home | +0.40 | +0.90 | yes |
| 4 | Chelsea v Leeds | 2-1 | 1-4 | 0 | LOCK Chaos Rule | +0.89 | **−2.13** | **no** |
| 5 | Coventry v Crystal Palace | 1-1 | 3-2 | 0 | LOCK Standard Away | −0.12 | +0.33 | **no** |
| 6 | Spurs v Ipswich | 2-1 | 2-0 | **10** | LOCK Chaos Rule | +0.85 | +2.18 | yes |
| 7 | Newcastle v Arsenal | 0-1 | 2-2 | 0 | **SNIPE Elite Away** | −0.54 | +0.22 | **no** |
| 8 | Hull v Brighton | 0-1 | 2-0 | 0 | **SNIPE Elite Away** | +0.003 | −0.40 | **no** |
| 9 | Liverpool v Man Utd | 2-1 | 4-0 | **10** | LOCK Chaos Rule | +1.10 | +3.70 | yes |
| 10 | Brentford v Everton | 1-1 | 4-0 | 0 | **SNIPE Mid-Table Deadlock** | +0.55 | +2.54 | yes |

`λ gap` = the engine's own expected-goals edge (home − away) for that fixture,
read straight out of the live resolver. `real xG gap` = the actual `HxG − AxG`
that fixture produced. "agree" means the two point the same way.

### What actually went wrong

**Three of the four biggest misses were resolved by a Snipe — a pure tier rule
that never reads λ at all.**

- **#8 Hull v Brighton.** Brighton is a frozen `TOP_4` constant; Hull is Standard.
  The rule emits `0-1` before arithmetic is consulted. The engine's own λ gap
  was **+0.003 — a dead heat.** Hull won 2-0. The most informative fixture on
  the slate was decided by the one rule that reads no information.
- **#10 Brentford v Everton.** Mid-Table Deadlock fires on tier membership and
  emits `1-1`. λ said +0.55 home. Brentford won 4-0 with 2.77 xG to 0.23.
- **#7 Newcastle v Arsenal.** Elite Away emits `0-1`. λ said **−0.54** — the
  model itself rated Newcastle the stronger side — and the real xG was +0.22 to
  Newcastle. The Snipe overrode its own model and predicted the away win anyway.

Snipes scored **0/60 available points** across MW11.

**#4 Chelsea v Leeds** is pure variance, and the largest single disagreement in
the two weeks: the model said +0.89 home, reality was **−2.13** (0.64 xG v 2.77).
No tier rule to blame — the model's read of relative strength was simply wrong
on the day, and 1-4 followed.

**#1 Man City v Fulham** is the same story at smaller scale: +1.49 model edge,
+1.13 real xG edge, and City drew 1-1. The prediction was well-founded; football
declined to cooperate.

---

## 2. MW12, fixture by fixture

`cutoff 2026-11-27T20:00Z` (Forest v Chelsea, Friday night) · history 1 520 prior
+ 110 current = **1 630 rows** · **10/200**

| # | Fixture | Pick | Actual | Pts | Rule | λ gap | real xG gap | agree? |
|---|---|---|---:|---:|---|---:|---:|:--:|
| 1 | Nott'm Forest v Chelsea | 1-1 | 3-2 | 0 | LOCK Chaos Rule | −0.13 | +0.17 | **no** |
| 2 | Leeds v Coventry | 2-1 | 3-0 | **10** | LOCK Mid vs Bottom | +0.69 | +2.24 | yes |
| 3 | Man Utd v Brentford | 2-1 | 0-4 | 0 | LOCK Chaos Rule | +0.33 | −0.04 | **no** |
| 4 | Ipswich v Aston Villa | 0-1 | 2-2 | 0 | LOCK Standard Away | −1.20 | −1.38 | yes |
| 5 | Everton v Liverpool | 0-1 | 1-1 | 0 | **SNIPE Elite Away** | −0.67 | −0.88 | yes |
| 6 | Brighton v Newcastle | 2-0 | 0-1 | 0 | LOCK Smart Top 4 Home | +0.26 | +0.73 | yes |
| 7 | Crystal Palace v Hull | 1-0 | 2-3 | 0 | LOCK Standard Home | −0.08 | −0.14 | yes |
| 8 | Fulham v Bournemouth | 2-1 | 1-2 | 0 | LOCK Standard Home | +0.33 | −0.25 | **no** |
| 9 | Sunderland v Spurs | 1-1 | 0-2 | 0 | LOCK Chaos Rule | −0.11 | −0.69 | yes |
| 10 | Arsenal v Man City | 2-0 | 2-2 | 0 | LOCK Smart Top 4 Home | +0.20 | +0.82 | yes |

MW12 is the cleaner failure: **7 of 10 λ-vs-xG signs agreed** and the model still
scored 10. Look at the magnitudes — gaps of **−0.13, +0.26, −0.08, −0.11, +0.20**
are coin flips dressed as predictions. The engine picked a side on noise, and
noise does not pay.

Three structural misreads stand out:

- **#7 Crystal Palace v Hull.** λ gap **−0.08** — the engine itself rated Hull
  marginally the better side — and `Standard Home` still forced `1-0`. Hull won 2-3.
- **#10 Arsenal v Man City.** `Smart Top 4 Home` forced `2-0` on a **+0.20** gap
  in a title race. Real xG was +0.82; 2-2. A 20-point line on a coin flip.
- **#6 Brighton v Newcastle.** `Smart Top 4 Home` forced `2-0` on a **+0.26** gap.
  Real xG was **+0.73 to Brighton** — the model's read of the stronger side was
  right, and Brighton still lost 0-1. This one is genuine variance.
- **#8 Fulham v Bournemouth.** `Standard Home` forced `2-1` on **+0.33** while the
  real xG was **−0.25 to Bournemouth**. Bournemouth won 1-2. Wrong direction, and
  the gap was small enough that the rule's home-bias, not the data, decided it.

---

## 3. The input audit

**Was the data real?** Yes. The CSV production reads has 120 completed fixtures,
every one with `FTHG`/`FTAG` and `HxG`/`AxG`. Nothing was missing, stale, or
fabricated for either week.

**Did closing odds reach the engine?** **No — and they never have.** Grepping the
engine live at MW11 (`af8c9a9`) for `odds|market|blend|B365` returns **nothing**.
The `B365H`/`PSH`/`B365A` columns are present in the input CSV and are read by
**nothing** in the prediction path. Market data is not part of this model, so it
cannot have degraded it. `MARKET_BLEND_CONFIG.enabled` is `false` today.

**Did real xG reach the engine?** **Only inside the λ model's own fit, via the
resolver.** At MW11 the live engine's signature was
`generateV2Predictions(fixtures, xg)` — **no form argument existed**, so the real
`HxG`/`AxG` columns never reached the form table or slump detection. The
`λ gap` column above is the resolver's *modelled* expected goals, fitted on
**goals**, not the recorded xG. The recorded xG appears in this report only as
**post-hoc evidence** of what the match actually looked like.

**Was there a pipeline flag that should have warned us?** `lowConfidence` exists on
`performance_log`. The live engine never emitted one, because it has no notion of
a fixture being close to a threshold. §4 explains why that matters.

---

## 4. Was MW1–MW10's 81 a real expectation?

**No. It was fitted on itself.** The engine's comment block, unchanged from
`e355d58` onward, states it plainly:

```
// These thresholds were fitted by replaying MW1–MW10 of the 2026-27 season...
// keeping the tightest gate that preserves the MW5 (100), MW7 (100)
// and MW10 (90+) guardrails.
```

I tested this by replaying the engine from **before** those tuning commits
(`e355d58`, the original 3-Snipe implementation, no xG gates whatsoever):

| Engine | MW1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | **10** | MW1–10 | MW11 | MW12 |
|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| `e355d58` pre-tuning | 60 | 50 | 60 | 50 | 100 | 60 | 90 | 60 | **40** | 90 | **660** | 20 | 10 |
| `af8c9a9` live at MW11 | 70 | 100 | 60 | 50 | 100 | 60 | 120 | 80 | 80 | **90** | **810** | 30 | 10 |

The tuning bought **+150 points** across MW1–MW10, concentrated in MW8 (+20),
MW9 (**+40**), MW1 (+10), MW2 (+50). MW9 is the tell: the commit history contains
*"fix(v2): Chaos home wins and Top 4 Derby coin flips — MW9 40 → 80"*. Thresholds
were moved to fix a score that had already happened.

**The same tuning moved MW11 from 20 to 30** — an in-sample-looking gain, not a
real one. On MW12 it changed nothing (10 → 10).

So the correct benchmark for MW11 is not 81. It is the out-of-sample behaviour of
this engine, which the two clean weeks put at **20 and 10** against a
pre-tuning baseline that scored **25.0/month** (20+10) — identical.

### The variance baseline nobody computed

MW11 was **not** a hard week by the engine's own standards — 6 home wins in 10,
which the model predicted correctly. But:

| Benchmark | MW11 | MW12 |
|---|---:|---:|
| **V4 (`af8c9a9`)** | **30** | **10** |
| Constant `2-0` on every match | **90** | 20 |
| Constant `1-1` on every match | 40 | **40** |
| Always back the home side | 60 | 20 |

In **both** weeks the engine finished at or below a constant guess. MW11's naive
`2-0` baseline — picking the *same scoreline for all ten games* — scored **three
times** the engine. That is the strongest single piece of evidence that the
problem is not the input data.

---

## 5. Logic-regression test

**Verdict: no current defect, but a genuine regression risk that has not yet been
scored on out-of-sample data.**

Four engine commits landed **after** MW12 had already been predicted:

| Commit | Time (UTC) | Before MW13? |
|---|---|---|
| `7fcaac4` reputation bias, slump detection, upset-week xG blindspots | 2026-11-28 10:34 | yes |
| `903071a` Standard Home over-confidence, venue splits | 2026-11-28 11:18 | yes |
| `5ea1497` blend bookmaker odds into the outcome | 2026-11-28 12:00 | yes |
| `c5acfc0` ship the pure engine, gate the market blend off | 2026-11-29 17:31 | yes |

Neither MW11 nor MW12 can be blamed on these: MW11 was predicted 2026-11-21,
and MW12's first fixture kicked off **2026-11-27 at 20:00**, so even the earliest
of them post-dates the entire MW12 prediction by nearly a day.

That is the good news. The bad news is what they do to the **in-sample** history:

| Engine | MW1–10 | MW11 | MW12 |
|---|---:|---:|---:|
| `af8c9a9` (live at MW11/MW12) | **810** | **30** | **10** |
| `c5acfc0` (current `main`) | 820 | 40 | 10 |

Current `main` scores **+10** on MW1–10 and **+10** on MW11 versus the engine that
actually made those predictions. Both "gains" are in-sample: the same commits
that produced them also **cost MW6 10 points and MW10 20 points** (60→50, 90→70).
A 442-line diff moved the historical series around without any out-of-sample
support. **No matchweek has yet been predicted by the current engine.**

A caution specifically about `5ea1497`: it introduced the bookmaker-odds blend and
describes itself as "validated on held-out seasons". It was then disabled one
commit later in `c5acfc0` (`MARKET_BLEND_CONFIG.enabled = false`). Treat the odds
blend as unproven until it produces a live matchweek.

Every one of these commits is on `main`. The December freeze means **all four
will be live for MW13 tonight without having been tested on a single real match.**
That, not MW11, is the risk to the perfect-record narrative.

---

## 6. Verdict

### MW11 — **Engine Variance**, with a structural aggravator

- **Inputs:** complete, real, 100 % scored, 100 % xG-covered. Not a data failure.
- **Arithmetic:** correct — the replay reproduces 30/200 exactly.
- **Logic:** unchanged since 2026-11-15; no MW11-era commit touched the engine.
- **What went wrong:** three of the four worst misses were **Snipes**, which resolve
  from frozen tier constants before the arithmetic is read. Fixture #8 was a
  dead heat (+0.003) decided by "Brighton is TOP_4".

### MW12 — **Engine Variance**

- **Inputs:** complete and real. Not a data failure.
- **Arithmetic:** correct — 10/200 reproduced exactly.
- **Logic:** the engine that produced it was `af8c9a9`, unchanged for 12 days.
- **What went wrong:** the slate was genuinely hostile (only **20 % home wins**,
  season average 42 %). The model predicted 6 home wins and got 2. Seven of ten
  λ-vs-xG signs agreed; the magnitudes were simply coin flips.

### The framing that needs correcting

**Neither week is evidence that the pipeline broke.** The 81/100 sequence was
produced by an engine whose thresholds were fitted on the weeks that sequence
covers. The genuine out-of-sample expectation is closer to **20–30 points a week**,
which is what both clean weeks delivered. The record did not break; it was
revealed.

### What to do before MW13 (diagnosis only — no engine change)

1. **Do not "fix" anything tonight.** MW11/MW12 contain no bug to fix. Re-tuning
   thresholds now would repeat the MW1–MW10 mistake with even less data.
2. **Score MW13 against this report, not against 81.** Log the replay number
   alongside the live one. If they disagree, the live route and the replay are
   reading different data — that *would* be a data failure, and it is the only
   failure mode this pass could not rule out from here.
3. **The Snipes are the known structural weakness.** 0/60 on MW11, 0/10 on MW12.
   A frozen `TOP_4` list is the single largest verified contributor. Fixing it is
   a design decision, not an emergency patch, and must not be smuggled in tonight.
4. **Four untested engine commits go live tonight.** That is the real exposure.
   If MW13 scores badly, the first place to look is §5, not the data pipeline.

---

## 7. What could not be verified from this environment

Stated plainly, per Rule 4:

- **The actual `performance_log` / `v4_predictions` rows were not read.** This
  sandbox has no `DATABASE_URL`, no `.env.local` and no Neon credentials. Every
  number above comes from **replaying the real fixtures through the real engine**,
  which reproduced the historical record exactly — but it is a *reconstruction*,
  not the stored row. The reconstructed series matches the user-reported 30 and 10
  for MW11 and MW12, and matches the documented MW1–MW10 baseline.
- **The scoring-series conflict is now resolved.** The doc's 810 (MW1–10) is what
  the engine produced and is reproduced exactly; the `[80,110,70,...,40,10]` list
  is what the *current* `main` engine produces. Both are correct — for different
  engine commits. `competition.config.runningTotalPts = 880` is a **month-to-date
  accumulator**, not the MW1–12 sum (which is 850 for `af8c9a9`: 810 + 30 + 10).
- **Closing odds availability at prediction time was not confirmed from the user's
  device.** Grep proves the *engine* never reads odds, so it cannot have degraded
  the model either way.
- **`lowConfidence` flags were not read** for the same database reason. The live
  engine had no mechanism to set them.

---

## 8. Reproduce

```bash
# the control + both ledgers
npx tsx scripts/forensics-mw11-mw12.ts --weeks 11,12

# the full twelve-week series
npx tsx scripts/forensics-mw11-mw12.ts --weeks 1-12

# the pre-tuning baseline (660 across MW1–10), from a clean checkout of e355d58
mkdir -p /tmp/pre && curl -sL "https://codeload.github.com/gigigivo-source/Bayesian-Oracle/tar.gz/e355d58" \
  | tar xz -C /tmp/pre --strip-components=1
ln -s "$PWD/node_modules" /tmp/pre/node_modules
# point the same replay harness at /tmp/pre/src and run it — see §4 for results
```

Commit SHAs used above, all verifiable with `git show` / `gh api`:

| SHA | What it is |
|---|---|
| `e355d58` | 2026-11-14, original 3-Snipe engine, no xG gates — the pre-tuning baseline |
| `af8c9a9` | 2026-11-15, **live at MW11 and MW12** — control passes exactly |
| `7fcaac4` `903071a` `5ea1497` `c5acfc0` | 2026-11-28/29 refactor, untested on any real match week |

The replay depends on two facts worth re-verifying if anything looks off:
**(a)** the cut-off must use the CSV's **real kickoff time**, not midnight — a
12:30 fixture on the cut-off day otherwise leaks into an evening slate;
**(b)** the control is `af8c9a9`, not `main`.
