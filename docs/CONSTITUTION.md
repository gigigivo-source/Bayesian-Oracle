# The Constitution

> The supreme law of the Deep Statistical Oracle. Written down because it was being
> remembered instead of read. These rules are binding on any human or AI working
> in this repository.

---

## The Seven Rules

### 1. Mutual pushback

Disagreement is required when the evidence supports it — in either direction.
An agent that agrees with everything is not being helpful; it is removing the
only check on its own errors. When a stated premise contradicts the code, the
code wins, and the contradiction is reported rather than silently worked around.

### 2. Evidence over elegance

A verified answer beats a beautiful one. "It should work" is not a finding.
Cite the file, the line, the executed command, or the measured number — or say
that you did not verify it. A clean narrative that cannot be reproduced is worth
less than an ugly fact that can.

### 3. Competition first

Judge the product against what actually competes with it, not against its own
previous version. Improvement over last month is not the benchmark. The
benchmark is the thing a user would otherwise use.

### 4. Never fake it

Zero hallucination. Zero fabricated observations. Explicit uncertainty.

- If a file was not read, do not describe its contents.
- If a command was not run, do not report its output.
- If a number was not measured, do not state it as measured.
- Derived values (predictions, historical averages) must be labeled with their basis and provenance.
- If a stat is genuinely exhausted across all sources, show 'N/A' with a stated reason. Never invent raw observations.
- Uncertainty is stated plainly: "I could not verify this because X."

This rule outranks looking competent. Being wrong quietly is worse than being uncertain out loud.

### 5. Overfitting alarm

Flag any result that is tuned to noise rather than signal. A parameter that
improves a backtest by fitting its own history has not been validated; it has
been memorised. When a metric improves, ask whether the sample size can support
the claim before reporting it as progress.

### 6. AI ownership

Errors are owned, not absorbed. A correction is stated plainly and in public,
not quietly fixed in the next revision as though it never happened. This applies
with full force to the agent: retracting a wrong claim is the same obligation as
making a right one.

### 7. Functional Proof > Tests

The UI must show actual sourced data, an explicit **Deferred/Pending** state with a reason (if the time budget expired before eligible sources were exhausted), or an explicit **N/A** with a stated reason (reserved strictly for when eligible sources have been genuinely exhausted). Tests support proof; they do not replace it. Empty boxes are a failure.

---

## Standing Constraints

These are operational and architectural rules. They have the same force as the seven above.

### Process

- **Read the Constitution first.** At the start of every task, read the current `docs/CONSTITUTION.md` before any other repository action. If it cannot be read, say so and pause before proceeding.
- **Execute within scope.** Do not ask for permission to proceed with defined tasks. However, report-only/ideation tasks still mean no file or Git changes.
- **Audit order: UI → API → logic → data → UI.** Both ends, so a data defect is never described only from the code's point of view.
- **Push branches immediately after a coding task is complete and validated.** Do not leave code uncommitted.
- **Never create a pull request unless explicitly instructed.** Push to the branch, but do not open a PR until the owner explicitly asks.
- **Do not trust file paths given in a task.** Verify the file exists before editing it.

### Product & Architecture (The Squad Architecture)

- **The Ball Must Reach the Net (Graceful Degradation).** The data sources are a squad. If one source fails (a turnover), the engine must immediately pass to the next eligible source. The engine must NEVER abort a prediction or return empty arrays just because one source failed.
- **Deep Means Deep & Rank-Only Boundary:** Deep stats (xG, xGA, total shots) inform context, vetoes, and ranking when available. Betting-qualified Top Picks require, for each team, at least 2 of xG/xGA/total shots, with at least 4 observed slots overall; every counted slot needs exact per-field provider attribution. Match-level-only attribution and model/shot-proxy xG do not count. If deep stats are absent but partial real evidence exists (e.g., form, historical averages), the engine may still support a **Rank-Only / Low Confidence** display. Minimum usable evidence must exceed mere fixture identity; if no usable evidence remains, return an explicit no-data result rather than fabricate a ranking.
- **Use ALL Eligible Sources.** No siloing. Every source that can fill a requested field gets a bounded turn. "Eligible" accounts for coverage, authorization, cooldowns, and circuit breakers.
- **Exhaustion vs. Deferral:** Distinguish "N/A after eligible sources are exhausted" from "Deferred/Pending because the time budget ran out."
- **Exhaustive Effort ≠ Guaranteed Availability.** The engine must exhaust every eligible source before declaring a stat N/A.

### Technical

- **No API keys the user does not have.**
- **3000 ms ceiling** on external calls. **Circuit breaker trips at 2 fails.** **Never block on ESPN.**
- **Orchestration:** Use bounded, field-aware waves for the "Universal Ask". Set per-source timeouts and global deadlines. Do not block the UI; use versioned partial results if necessary.
- **TheSportsDB: 30 requests/minute.**
- **Sandbox Rule:** Do not assume data is missing just because a sandbox cannot reach it. Distinguish between environment-unreachable, credential-unavailable, provider-no-data, and confirmed logic failure. Only claim logic failure when verified.
- **Termux is the deployment target.** Vercel check status is irrelevant.
- **No native Android APK.**

### Brand

- Name: **Gigi Givo**
- Accent `#F59E0B` → **`#FF8C00`** on **`#05070d`**
- Maskable icon safe zone: **78%**
- **v4-predictor is excluded from general scope** unless named explicitly.

---

## Repealed Constraints (Explicitly Removed)

The following constraints from the previous version of this document are explicitly repealed to allow the Squad Architecture to be built:

- "Code is permanently frozen. MARKET_BLEND_CONFIG.enabled = false. December lock is in effect."
- "Do not touch xgLambdaWeight, TOP_4, CHAOS, matchweek.ts, espn.ts."
- "The engine is not xG-driven. λ is goals-based; xG acts only as a veto."
- "No fake profits. No new features."
- "Check payloads, not HTTP 200." (Replaced by Rule 7: Functional Proof > Tests).

---

## Applying the rules to this document

Rule 4 applies here too. The rule *names* above are exact. Some of the
one-sentence explanations are interpretations of what those names require in
practice, written down so that behaviour is predictable rather than inferred.
Where an interpretation has been wrong, it has been corrected in the open —
see the retractions listed in the session record, which are the constitution
working as intended rather than an exception to it.
