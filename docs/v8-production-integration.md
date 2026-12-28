# V8 production integration

## Decision and status

The main prediction view now uses **V8 as the active engine**. The canonical UI is
`/v8-predictor`; `/v4-predictor` is a compatibility URL that renders the same V8
view. The home menu links to `/v8-predictor`. V4/V6 predictions are not used as
fallbacks.

This is an executive deployment decision, **not a claim that V8 passed the frozen
championship gate**. The research report still records `championQualified=false`:
the fresh-exam paired interval included zero and the exam had 721 rather than the
required like-for-like 722 rows. No leaderboard-winning claim is made by this
integration.

## Evidence boundary

The fit, protocol, archive hash, inner-validation diagnostics, and replay results
above come from repository scripts, archives, and reports. User-supplied V4–V12
history and performance claims are not treated as independent repository
evidence; no V12/V13 artifacts were found in this checkout. In particular, this
integration does not claim that V8 is champion-qualified or has improved the
production leaderboard.

## API and UI

- `GET /api/v8-predictor/auto?week=N` calls `getAutoRoute(request, "v8")`.
- The route resolves the same pre-kickoff fixture slate as the existing auto
  routes, then calls `resolveV8SlateInputs` and `predictV8Ensemble` through
  `generateV8Predictions`.
- A complete V8 row returns `status: "ready"`, a scoreline,
  `targetPts: 20`, and model diagnostics (`expectedPoints`,
  `outcomeProbability`, `exactProbability`, and goal means).
- An incomplete row returns `status: "data_insufficient"`, `prediction: null`,
  `targetPts: 0`, and a reason. The UI renders **DATA INSUFFICIENT / No pick**,
  disables manual overrides, and excludes the row from scorecard calculations.
- Only a complete slate is persisted as a new forecast snapshot. V8 snapshots
  use the `...:v8` matchweek namespace. An incomplete response can settle an
  already-saved V8 snapshot from provider-verified post-match results, but never
  creates a guessed prediction.

The V8 card displays model expected points and outcome probability as model
diagnostics. They are separate from the leaderboard's flat **20 exact / 10
outcome-only / 0 miss** scoring.

## Frozen model and causal inputs

`src/lib/backtest/v8ProductionModel.json` contains the two regularized NB2
regressions and training-only scaler. Its provenance records:

- protocol `v8-no-cheat-1`;
- non-EPL training only;
- selected ridge **10** from the existing non-EPL chronological validation;
- **2,645** final-fit fixtures;
- training archive SHA-256
  `b9e918880b839293b866ac414114b499d279d972b33e95bd3f69755274dad218`;
- no fresh EPL exam used for fitting, `status: training_complete_fresh_exam_pending`,
  `productionDeploymentApproved: false`, and `championQualified: false`.
  These research statuses remain unchanged; the app activation is the requested
  executive integration decision, not a new statistical approval.

Reproduce the artifact without reading a holdout:

```bash
npm run backtest:v8:export-model
# or choose explicit paths:
npx tsx scripts/export-v8-production-model.ts \
  --training-archive=data/historical/phase10/merged-historical-xg.json.gz \
  --out=src/lib/backtest/v8ProductionModel.json
```

The exporter refits only the frozen non-EPL train+validation window and refuses
a non-converged result. `getV8ProductionModel` validates the artifact shape,
feature order, parameter values, convergence, and scaler before any prediction.
App and test imports use the `@/lib/backtest/v8ProductionModel` alias. The
standalone `tsx -e` eval/CommonJS interop can resolve a same-named JSON artifact
even for a static alias import. Use a **dynamic** alias import for a standalone
smoke check (or an explicit `.ts` import); the API uses exactly that dynamic
path. Verified result: `loaded=true`, `fixtures=2645`, `ridge=10`, and both
regressions converged. The Next.js production build also resolves the app alias
to the loader.

The live server adapter uses the canonical stats lifecycle and the existing
same-book market adapter. It requires the exact ten team observations and three
market probabilities used by the frozen feature extractor. It rejects missing,
duplicate, conflicting, wrong-fixture, late, post-kickoff, anchor/proxy, or
non-bookmaker inputs. The same-book parser also rejects duplicate selections,
blank/consensus labels, non-finite prices, and non-null h2h lines instead of
overwriting them. The forecast cutoff is taken after both provider
operations resolve. A client-observed bookmaker response timestamp remains
labelled `client-observed-response`; it is not relabelled as source-reported
odds time.

The live-only bridge admits explicitly mapped canonical observations while
preserving their source, measurement basis, timestamps, and sample sizes:
ESPN supplies rolling goals for/against and can supply an already-canonical
`season_average` goals observation without relabelling it, Bzzoiro supplies
rolling xG/xGA, and PitchAPI retains its `season_average` basis and sample counts.
It does not relabel those inputs as Understat `rolling_average` or Oracle Academy
historical averages. Unsupported provider/metric combinations fail closed. The
archived extractor and `v8-no-cheat-1` protocol are unchanged; a new training arm
would require explicit versioning. Only timestamped decision-phase lines from
named books are eligible; closing prices, ESPN Pickcenter, and Bzzoiro consensus
are not executable-book inputs. Incomplete named-book lines are skipped in favor
of another complete same-book H/D/A line; no leg is imputed and the overround gate
remains strict. V8 responses include per-fixture `marketDiagnostics` with the
selected and skipped bookmakers, and development logs include the blocking
metric, basis, or market constraint. Failed rows also include concise
`statsDiagnostics` (`fromCache` plus source/status/reason summaries, never
provider URLs or payloads). V8 retries cached stats results that contain no
canonical observations. Fixture-level no-data and identity-mismatch responses
do not trip the shared provider circuit breaker; timeout, network, and access
failures still do.

## Verification and safe PR steps

1. Run the focused V8 and existing predictor suites, TypeScript, ESLint, and a
   production build. Keep the known unrelated baseline failures separate.
2. Review the model artifact diff and confirm the exporter reproduces it exactly.
3. Run a causal fixture replay with complete inputs and verify that late/missing
   inputs produce `data_insufficient`, never a V4/V6 scoreline.
4. Exercise the upcoming-matchweek UI at `/v8-predictor` and the compatibility
   URL `/v4-predictor`; check ready cards, insufficient cards, overrides, and
   scorecard denominators.
5. Confirm complete V8 snapshots use the V8 namespace and incomplete slates do
   not create new snapshots.
6. Open a PR from `arena/081e2a16-bayesian-oracle`, include the focused test
   output and the validation caveat above, and request review before merge.
   Do not describe the deployment as statistically validated or champion-qualified
   without a new independent exam.

### Read-only smoke result

On 2026-12-25, a direct `GET /api/v8-predictor/auto?week=17` smoke check was run
with `DATABASE_URL` and `BZOOIRO_KEY` empty and persistence disabled. It returned
HTTP 200, `engine: "v8"`, and ten `data_insufficient` rows because ESPN,
Oracle/Understat, and odds inputs were unavailable. It produced no pick and no
database write. This verifies the fail-closed route path, not a live MW31 exam or
a performance claim.

Focused checks:

```bash
npm run typecheck
npx vitest run \
  src/lib/v8-predictor.test.ts \
  src/lib/v8-predictor-server.test.ts \
  src/app/api/v8-predictor/auto/route.test.ts \
  src/app/v4-predictor/v8-card.test.tsx \
  src/lib/backtest/v8Ensemble.test.ts \
  src/lib/backtest/constitutionGuardedFeatures.test.ts \
  src/app/api/v6-predictor/auto/route.test.ts \
  src/app/v4-predictor/scorecard.test.tsx
npm run lint
npm run build:verify
```
