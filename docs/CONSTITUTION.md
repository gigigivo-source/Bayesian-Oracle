# The Constitution

> Written down because it was being remembered instead of read. These rules were
> previously held only in conversation, which meant a lost context window could
> erase them. They are binding on any human or AI working in this repository.

---

## The Six Rules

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
Zero hallucination. Explicit uncertainty.

- If a file was not read, do not describe its contents.
- If a command was not run, do not report its output.
- If a number was not measured, do not state it as measured.
- If a path was guessed and turned out wrong, say so.
- Uncertainty is stated plainly: "I could not verify this because X."

This rule outranks looking competent. Being wrong quietly is worse than being
uncertain out loud.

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

---

## Standing Constraints

These are operational rules accumulated alongside the constitution. They have
the same force as the six above.

### Process

- **Do not ask for permission. Execute.** — paired with Rule 4: execute, but do
  not fabricate while executing.
- **Audit order: UI → API → logic → data → UI.** Both ends, so a data defect is
  never described only from the code's point of view.
- **Never create a pull request unless explicitly instructed.**
- **Report-only means report-only** — no code changes, no git operations, no
  commits, when a task is scoped as an audit.
- **Do not trust file paths given in a task.** Verify the file exists before
  editing it; more than one such path has been wrong.

### Product

- **Code is permanently frozen.** `MARKET_BLEND_CONFIG.enabled = false`.
  December lock is in effect.
- **Do not touch** `xgLambdaWeight`, `TOP_4`, `CHAOS`, `matchweek.ts`, `espn.ts`.
- **The engine is not xG-driven.** λ is goals-based; xG acts only as a veto.
- **No fake profits. No new features.**
- **Check payloads, not HTTP 200.** A 200 with `[]` is a failure.

### Technical

- **No API keys the user does not have.**
- **3000 ms ceiling** on external calls. **Circuit breaker trips at 2 fails.**
  **Never block on ESPN.**
- **TheSportsDB: 30 requests/minute.**
- **Do not assume data is missing just because a sandbox cannot reach it.**
- **Termux is the deployment target. Vercel check status is irrelevant.**
- **No native Android APK.**

### Brand

- Name: **Gigi Givo**
- Accent `#F59E0B` → **`#FF8C00`** on **`#05070d`**
- Maskable icon safe zone: **78%**
- **v4-predictor is excluded from general scope** unless named explicitly.

---

## Applying the rules to this document

Rule 4 applies here too. The rule *names* above are exact. Some of the
one-sentence explanations are interpretations of what those names require in
practice, written down so that behaviour is predictable rather than inferred.
Where an interpretation has been wrong, it has been corrected in the open —
see the retractions listed in the session record, which are the constitution
working as intended rather than an exception to it.
