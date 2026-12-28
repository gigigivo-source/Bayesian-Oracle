# V8 operational validation record

## Status and evidence boundary

Operational validation is separate from the frozen historical certification exam.
The operator reports that a live `/api/v8-predictor/auto` run produced a complete
10-match slate using real provider pre-match observations and decision markets.
This is recorded as an **operator-reported operational result**, not as an
independently reproduced result in this checkout. The last repository-documented
read-only smoke result, dated 2026-12-25, produced ten `data_insufficient` rows
because provider inputs were unavailable; that result verifies fail-closed route
behavior only.

No historical archive reconstruction is required or authorized by this record.

## Evidence required for a verified operational claim

A verified operational run should record, without provider URLs or payloads:

- UTC run timestamp, route/query, code commit, and model artifact SHA-256;
- HTTP status, `engine`, and all ten row statuses;
- selected and skipped bookmaker diagnostics, plus concise stats diagnostics for
  failed rows;
- confirmation that inputs were causal and pre-kickoff, used complete same-book
  H/D/A lines, preserved native measurement bases, and retained the strict
  overround gate;
- confirmation that no fallback engine, imputed values, or post-match observations
  were used.

Until that evidence is attached, the run must not be described as independently
validated, statistically validated, or champion-qualified. “Real-time xG” should
not be used as a blanket description: provider observations retain their native
rolling, season, or historical bases and timestamps.

## Frozen research result

The frozen exam remains at **721 eligible rows** and does not pass the 722-row
champion gate. `src/lib/backtest/v8ProductionModel.json` remains unchanged:

- `championQualified: false`;
- `productionDeploymentApproved: false`;
- SHA-256 `e5c3f0d29bfb6c36dbf62eb22d7c8a5945fcadd9572d176b65a9fc7f63756b7c`.

Operational use of the live route does not alter those research statuses or
establish statistical significance, overfitting resistance, or production
approval. This documentation makes no route or model change.
