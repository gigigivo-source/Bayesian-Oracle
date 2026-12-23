# ADR: Player props are excluded from lockable and captured bets

**Date:** 2026-12-23 · **Status:** Accepted (Phase 2 — Provider Coverage, Fix C)

## Context

Player-level markets exist in three places:

1. `src/lib/engine/players.ts` — `generatePlayerMarkets()` builds anytime-scorer,
   brace, and player shots-on-target lines from per-90 season stats, served only
   by the display endpoint `GET /api/players` (fed by API-Football's
   *topscorers* roster endpoint).
2. `src/lib/engine/oracle.ts` family 14 (`player_props`) — despite the name,
   these are **team-level** total-shots lines and remain settleable like any
   other team market.
3. External/book legs — a legacy slip or imported pick can carry a genuinely
   player-level market name (e.g. "Anytime Goalscorer").

Without an explicit rule, a captured player-prop leg is unresolvable by the
Market Registry: it falls through to `pending`, rides the 24-hour settlement
grace window, and is silently VOIDed as `no-data` — a losing experience that
looks like a data outage instead of a product decision.

## Decision

**Exclude player props from lockable and captured bets.** Concretely:

- `isPlayerPropMarket()` in `src/lib/engine/unsupportedMarkets.ts` recognizes
  explicit player markers (`scorer`, `brace`, `player props`, `player to …`,
  `assists o/u`, `to assist`). Team markets such as "Both Teams To Score" or
  "{team} Total Shots O/U" never match.
- Legacy slip recovery rejects such legs up front
  (`leg_N_uses_player_prop`) — the Phase-1 principle applied to a new family:
  *no market can be captured if it cannot be settled.*
- The selector's `UNVERIFIABLE_PATTERNS` include the player-prop markers, so
  such a market can never occupy a Top-N slot or become a lock.
- The `/api/players` display route is unaffected: showing model probabilities
  is not capture.

## Alternatives considered

- **Integrate a dedicated player-stat source.** None of the 14 registered
  canonical handlers publishes player-level match statistics (see
  `docs/SOURCE_COVERAGE_MATRIX.md`); the only player feed in the repo is a
  roster/topscorers listing, which has no per-match player lines. Adding a
  provider is a procurement + rights + normalizer project, not a wiring task.
- **Settle player props from the event timeline.** The ESPN timeline carries
  goalscorer text but no stable player identifiers, no assists, and no shot
  events — enough for an occasional sanity check, not a settlement source.

## Consequences

- Player props cannot be tracked as bets until a player-level match-stat
  source is registered in the canonical chain; lifting this ADR requires that
  source plus a registry entry (Phase-1 contract) for each prop family.
- Known gap: a book leg named only "{Player Name} To Score" without the word
  "player" or "scorer" is not distinguishable from a team market by name
  alone; recovery still requires named-book, odds, and probability validation.
