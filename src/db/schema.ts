import { sql } from "drizzle-orm";
import {
  jsonb,
  pgTable,
  serial,
  text,
  timestamp,
  integer,
  real,
  boolean,
  uniqueIndex,
  index,
  date,
  numeric,
  check,
} from "drizzle-orm/pg-core";

// Suppress unused-import warning
void (boolean as unknown);

// ─── Error monitoring ─────────────────────────────────────────────────────────
// Captured runtime errors + health events (Sentry-style, self-hosted).
// Read via /api/monitoring.
// ─── Referee Stats (empirical cards-per-game rate by referee name) ────────────
export const refereeStats = pgTable("referee_stats", {
  id:               serial("id").primaryKey(),
  name:             text("name").notNull().unique(),
  cardsPerGame:     real("cards_per_game").notNull().default(3.5),
  foulsPerGame:     real("fouls_per_game").notNull().default(21.0),
  penaltiesPerGame: real("penalties_per_game").notNull().default(0.27),
  redCardRate:      real("red_card_rate").notNull().default(0.08),
  strictness:       real("strictness").notNull().default(1.0), // vs league avg
  updatedAt:        timestamp("updated_at").defaultNow().notNull(),
});

export const errorLog = pgTable("error_log", {
  id:        serial("id").primaryKey(),
  level:     text("level").notNull().default("error"), // error | warn | info
  source:    text("source").notNull(),                 // route / module that threw
  message:   text("message").notNull(),
  stack:     text("stack"),
  context:   jsonb("context"),                         // arbitrary metadata
  createdAt: timestamp("created_at").defaultNow().notNull(),
});

// ─── Daily Picks ──────────────────────────────────────────────────────────────
// Records each day's published picks so outcomes can be settled and reported.
export const dailyPicks = pgTable("daily_picks", {
  id:         serial("id").primaryKey(),
  pickDate:   text("pick_date").notNull(),  // YYYY-MM-DD
  match:      text("match").notNull(),
  league:     text("league").notNull(),
  leagueSlug: text("league_slug"),
  eventId:    text("event_id"),
  picks:      jsonb("picks").notNull(),     // top3 [{name, selection, hitRate, outcome}]
  hits:       integer("hits").notNull().default(0),
  misses:     integer("misses").notNull().default(0),
  pending:    integer("pending").notNull().default(0),
  status:     text("status").notNull().default("pending"), // pending | settled
  createdAt:  timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  // /api/cron settles by `status = 'pending'`; /api/cron/settle counts the
  // same predicate on every pass. Neither had an index.
  index("daily_picks_status_idx").on(table.status),
  // /api/daily-picks reads a single day by (pick_date, event_id).
  index("daily_picks_pick_date_idx").on(table.pickDate),
  index("daily_picks_event_id_idx").on(table.eventId),
  // A fixture's event ID is the shared identity used by the web route and the
  // cron writer; enforce one daily-pick row per event across concurrent runs.
  uniqueIndex("daily_picks_event_id_uidx")
    .on(table.eventId)
    .where(sql`${table.eventId} IS NOT NULL`),
]);

// ─── Team Profiles ────────────────────────────────────────────────────────────
// Cached real per-team stat profiles (multi-provider data mesh).
// TTL-checked on read — avoids re-fetching ESPN on every prediction.
export const teamProfiles = pgTable("team_profiles", {
  id:        serial("id").primaryKey(),
  teamKey:   text("team_key").notNull(),    // normalised "slug|teamname"
  profile:   jsonb("profile").notNull(),    // full MeshProfile
  providers: jsonb("providers").notNull(),  // string[] of contributing sources
  updatedAt: timestamp("updated_at").defaultNow().notNull(),
});

// ─── Immutable ranking forecast snapshots ────────────────────────────────────
// Frozen A–E forecast payloads. Settlement outcomes and actual results live
// only in performance_log; a database trigger rejects UPDATE and DELETE here.
//
// Append-only quality versioning (Option B): a (event, mode) pair may hold a
// chain of rows, but a writer only appends when the new row's
// data_completeness_score is STRICTLY higher than the current best — never a
// downgrade, never a mutation. Readers treat the highest-scoring row (earliest
// captured wins ties) as the Official Pre-Match Lock.
export const rankingForecastSnapshots = pgTable("ranking_forecast_snapshots", {
  id:               serial("id").primaryKey(),
  eventId:          text("event_id").notNull(),
  rankingMode:      text("ranking_mode").notNull(),
  kickoffAt:        timestamp("kickoff_at", { withTimezone: true }).notNull(),
  capturedAt:       timestamp("captured_at", { withTimezone: true }).defaultNow().notNull(),
  modelVersion:     text("model_version").notNull(),
  forecastPayload:  jsonb("forecast_payload").notNull(),
  inputProvenance:  jsonb("input_provenance").notNull(),
  snapshotHash:     text("snapshot_hash").notNull(),
  /**
   * Quality of this frozen forecast (0..100, rounded from
   * prediction.match.dataCompletenessScore). Drives the strictly-higher
   * append gate and the reader's official-lock selection.
   */
  dataCompletenessScore: integer("data_completeness_score").notNull(),
}, (table) => [
  // Serves the per-event version scan; (event, mode) uniqueness is gone by
  // design — versions coexist and the reader picks the best score.
  index("ranking_forecast_snapshots_event_idx").on(table.eventId),
  index("ranking_forecast_snapshots_kickoff_idx").on(table.kickoffAt),
  check("ranking_forecast_snapshots_mode_check", sql`${table.rankingMode} IN ('A', 'B', 'C', 'D', 'E')`),
  check("ranking_forecast_snapshots_capture_before_kickoff_check", sql`${table.capturedAt} < ${table.kickoffAt}`),
]);

export type RankingForecastSnapshot = typeof rankingForecastSnapshots.$inferSelect;
export type NewRankingForecastSnapshot = typeof rankingForecastSnapshots.$inferInsert;

// ─── Predictions ──────────────────────────────────────────────────────────────
// Stored ĞIGI GIVØ prediction runs (learning log).
export const predictions = pgTable("predictions", {
  id:               serial("id").primaryKey(),
  matchLabel:       text("match_label").notNull(),
  homeTeam:         text("home_team").notNull(),
  awayTeam:         text("away_team").notNull(),
  league:           text("league").notNull(),
  matchDate:        text("match_date").notNull(),
  leagueSlug:       text("league_slug"),
  eventId:          text("event_id"),
  /** Nullable for legacy prediction runs whose ranking mode was never stored. */
  rankingMode:      text("ranking_mode"),
  forecastSnapshotId: integer("forecast_snapshot_id").references(() => rankingForecastSnapshots.id),
  tournamentStage:  text("tournament_stage").notNull(),
  topPick:          text("top_pick").notNull(),
  topHitRate:       real("top_hit_rate").notNull(),
  totalMarkets:     integer("total_markets").notNull(),
  qualifiedMarkets: integer("qualified_markets").notNull(),
  dataCompleteness: integer("data_completeness").notNull(),
  result:           jsonb("result").notNull(),
  createdAt:        timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  index("predictions_forecast_snapshot_idx").on(table.forecastSnapshotId),
  check(
    "predictions_ranking_mode_check",
    sql`${table.rankingMode} IS NULL OR ${table.rankingMode} IN ('A', 'B', 'C', 'D', 'E')`,
  ),
]);

export type PredictionRow = typeof predictions.$inferSelect;
export type NewPrediction  = typeof predictions.$inferInsert;

// ─── Performance Log ──────────────────────────────────────────────────────────
// Stores each ranking-mode Top-10 snapshot plus its eventual settlement. A–E
// rows are eligible for comparison only when `is_pre_match` is true; legacy and
// retrospective rows default false because their prediction-time inputs are unknown.
export const performanceLog = pgTable("performance_log", {
  id:              serial("id").primaryKey(),
  eventId:         text("event_id").notNull(),
  matchLabel:      text("match_label").notNull(),
  homeTeam:        text("home_team").notNull(),
  awayTeam:        text("away_team").notNull(),
  league:          text("league").notNull(),
  leagueSlug:      text("league_slug"),
  competitionName: text("competition_name"),         // human-readable, e.g. "Premier League"
  matchDate:       text("match_date").notNull(),
  homeScore:       integer("home_score"),
  awayScore:       integer("away_score"),
  /** Only verified provider results may be used as final scores. */
  actualResultStatus: text("actual_result_status").notNull().default("unverified"),
  actualResultSource: text("actual_result_source"),
  actualResultVerifiedAt: timestamp("actual_result_verified_at", { withTimezone: true }),
  actualResultReason: text("actual_result_reason"),
  totalPicks:      integer("total_picks").notNull(),
  hits:            integer("hits").notNull(),
  misses:          integer("misses").notNull(),
  pending:         integer("pending").notNull(),
  accuracy:        real("accuracy").notNull(),       // hits / (hits+misses)
  top10Detail:     jsonb("top10_detail").notNull(),  // full top10 with outcomes
  // Phase-2 provenance rollup: { "<source>": count } over the row's settled
  // detail picks (settledBy labels) — feeds GET /api/coverage. Null on rows
  // settled before provenance existed or with no stamped pick.
  settledByBreakdown: jsonb("settled_by_breakdown"),
  lowConfidence:   boolean("low_confidence").notNull().default(false), // confidence gate flag
  rankingMode:     text("ranking_mode").notNull().default("B"),
  // True only when this exact ranking snapshot was stored before kickoff.
  // Existing/retrospective rows default false and are excluded from mode
  // performance comparisons because their prediction-time inputs are unknown.
  isPreMatch:      boolean("is_pre_match").notNull().default(false),
  /** Links mutable settlement projection to its frozen A–E forecast. */
  forecastSnapshotId: integer("forecast_snapshot_id").references(() => rankingForecastSnapshots.id),
  // ── Dedicated feature tracking (independent of the ranking modes) ─────────
  // Discriminator for the standalone feature dashboards, kept fully separate
  // from the A–E ranking-mode rows:
  //   'corners' — Sure Bet Corners pick      (/performance/corners)
  //   'first5'  — First 5 Minutes pick       (/performance/first5)
  //   NULL      — main ranking-mode pick     (/performance, /performance/modes)
  // Feature rows are written only by the two feature routes (never by the
  // ranking-mode writers) and are settled by the feature pass of the
  // settlement cron (/api/cron/settle).
  feature:         text("feature"),
  // ── Sure Bet Corners (rankingMode = 'S') verification fields ──────────────
  // One row per sure-bet corner pick. `outcome` drives the post-match
  // verification chip (/api/sure-corners/verify): 'pending' rows are
  // evaluated once the match finishes and stamped with WIN | LOSS | PUSH |
  // VOID plus `settledAt`. The remaining columns are nullable so rows
  // written by the other ranking-mode writers are unaffected.
  market:          text("market"),                    // e.g. "Total Corners O/U 9.5"
  selection:       text("selection"),                 // e.g. "Over 9.5"
  outcome:         text("outcome").default("pending"),// pending | WIN | LOSS | PUSH | VOID
  hitRate:         real("hit_rate"),                  // predicted hit rate at pick time
  confidence:      text("confidence"),                // "HIGH" for sure-bet picks
  settledAt:       timestamp("settled_at"),           // set when the pick is verified
  createdAt:       timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  // The real idempotency guard for ranking-mode rows.
  //
  // Ranking-mode writers capture snapshots in more than one path. The unique
  // index makes repeated requests and overlapping cron runs idempotent, so a
  // match cannot be double-counted in the A–E mode comparisons.
  //
  // PARTIAL on purpose: only verified pre-match snapshots (feature IS NULL
  // AND is_pre_match = true) participate. Feature rows and legacy/unverified
  // records cannot block a trustworthy forecast from being captured later.
  uniqueIndex("performance_log_event_mode_idx")
    .on(table.eventId, table.rankingMode)
    .where(sql`feature IS NULL AND is_pre_match = true`),
  // Preserve idempotency for legacy/manual unverified saves without letting
  // those rows block the separate verified pre-match snapshot for that event.
  uniqueIndex("performance_log_unverified_event_mode_idx")
    .on(table.eventId, table.rankingMode)
    .where(sql`feature IS NULL AND is_pre_match = false`),
  // Feature writers may run concurrently for the same fixture. Their immutable
  // pick identity is event + feature + market + selection, independent of the
  // ranking-mode sentinel used for display/settlement routing.
  uniqueIndex("performance_log_feature_pick_uidx")
    .on(table.eventId, table.feature, table.market, table.selection)
    .where(sql`${table.feature} IS NOT NULL AND ${table.market} IS NOT NULL AND ${table.selection} IS NOT NULL`),
  // Every dashboard and every settlement sweep filters on these, and the table
  // had no non-unique indexes at all: /api/cron/settle scans
  // (feature, outcome) for the pending refresh while /api/cron/settle's
  // feature pass scans (rankingMode, outcome).
  index("performance_log_feature_outcome_idx").on(table.feature, table.outcome),
  index("performance_log_mode_idx").on(table.rankingMode),
  // ── Read-path indexes (added after a query audit, not speculatively) ───────
  //
  // `match_date` is a TEXT column holding 'YYYY-MM-DD'. Every date-windowed
  // dashboard reads it with `gte(matchDate, sinceDay)` and then pulls up to
  // 20,000-30,000 rows:
  //   /api/performance/leagues  → gte(matchDate, sinceDay).limit(20000)
  //   /api/performance/modes    → gte(matchDate, window.from).limit(30000)
  //   /api/first-5-minutes/results → range predicate + ORDER BY matchDate DESC
  // ISO day strings sort chronologically, so a plain btree on the text column
  // serves both the range filter and the ORDER BY.
  index("performance_log_match_date_idx").on(table.matchDate),
  // Ranking-mode comparisons only trust snapshots captured before kickoff.
  index("performance_log_prematch_date_idx")
    .on(table.matchDate)
    .where(sql`feature IS NULL AND is_pre_match = true`),

  // `outcome` is compared to 'pending' by every settlement sweep and by the
  // two count() health checks in /api/cron/settle. The existing
  // (feature, outcome) index cannot serve a bare `outcome = 'pending'` scan
  // because `feature` is not constrained in those queries.
  index("performance_log_outcome_idx").on(table.outcome),

  // `event_id` is filtered on its own by settlement and save routes. Both
  // unique event/mode indexes are partial to keep feature products separate,
  // so this full event-id index remains useful for settlement lookups.
  index("performance_log_event_id_idx").on(table.eventId),

  // The (league_slug, competition_name) pair drives the competition-name
  // backfill sweep in /api/cron/settle, which runs on every settlement pass.
  index("performance_log_league_slug_idx").on(table.leagueSlug),
  uniqueIndex("performance_log_forecast_snapshot_uidx")
    .on(table.forecastSnapshotId)
    .where(sql`forecast_snapshot_id IS NOT NULL`),
  check(
    "performance_log_actual_result_status_check",
    sql`${table.actualResultStatus} IN ('pending', 'verified', 'unavailable', 'unverified')`,
  ),
  check(
    "performance_log_verified_score_check",
    sql`${table.actualResultStatus} <> 'verified' OR (${table.homeScore} IS NOT NULL AND ${table.awayScore} IS NOT NULL AND ${table.homeScore} >= 0 AND ${table.awayScore} >= 0 AND ${table.actualResultSource} IS NOT NULL AND ${table.actualResultVerifiedAt} IS NOT NULL)`,
  ),
  check(
    "performance_log_pending_score_check",
    sql`${table.actualResultStatus} <> 'pending' OR (${table.homeScore} IS NULL AND ${table.awayScore} IS NULL)`,
  ),
]);

export type PerformanceRow = typeof performanceLog.$inferSelect;
export type NewPerformance  = typeof performanceLog.$inferInsert;

// ─── User Settings ────────────────────────────────────────────────────────────
export const userSettings = pgTable("user_settings", {
  id:          serial("id").primaryKey(),
  pin:         text("pin").notNull(),
  displayName: text("display_name"),
  createdAt:   timestamp("created_at").defaultNow().notNull(),
});

// ─── Bankroll ─────────────────────────────────────────────────────────────────
export const bankroll = pgTable("bankroll", {
  id:          serial("id").primaryKey(),
  type:        text("type").notNull(),        // deposit | withdraw | bet | win
  amount:      real("amount").notNull(),      // positive = in, negative = out
  balance:     real("balance").notNull(),     // running balance after this entry
  description: text("description").notNull(),
  matchLabel:  text("match_label"),
  odds:        real("odds"),
  stake:       real("stake"),
  profit:      real("profit"),
  createdAt:   timestamp("created_at").defaultNow().notNull(),
});

export type BankrollRow = typeof bankroll.$inferSelect;

// ─── Accumulator Slips ────────────────────────────────────────────────────────
// ─── Value Bet Tracking ───────────────────────────────────────────────────────
export const valueBetLog = pgTable("value_bet_log", {
  id:              serial("id").primaryKey(),
  eventId:         text("event_id").notNull(),
  leagueSlug:      text("league_slug").notNull(),
  competitionName: text("competition_name"),     // human-readable, e.g. "La Liga"
  match:           text("match").notNull(),
  matchDate:       text("match_date").notNull(),
  marketName:      text("market_name").notNull(),
  selection:       text("selection").notNull(),
  oracleProb:      real("oracle_prob").notNull(),
  bookOdds:        real("book_odds").notNull(),
  /** Named bookmaker that supplied the direct quote; null on legacy rows. */
  bookProvider:    text("book_provider"),
  valueEdge:       real("value_edge").notNull(),
  kellyStake:      real("kelly_stake").notNull().default(0),
  stake:           real("stake").notNull().default(10),
  potentialReturn: real("potential_return").notNull().default(0),
  outcome:         text("outcome").notNull().default("pending"), // pending | won | lost | void
  actualReturn:    real("actual_return"),
  pnl:             real("pnl"),
  lowConfidence:   boolean("low_confidence").notNull().default(false), // confidence gate flag
  rankingMode:     text("ranking_mode").notNull().default("B"),
  // Only true when the row was captured from an exact trusted fixture before kickoff.
  // Historical and manually imported value bets remain excluded by default.
  isPreMatch:      boolean("is_pre_match").notNull().default(false),
  createdAt:       timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  // Same date-windowed read pattern as performance_log: the leagues and modes
  // dashboards pull up to 20,000-30,000 rows with gte(matchDate, sinceDay).
  index("value_bet_log_match_date_idx").on(table.matchDate),
  // /api/cron/settle counts `outcome = 'pending'` on every pass.
  index("value_bet_log_outcome_idx").on(table.outcome),
  // The competition-name backfill filters on league_slug with a NULL check on
  // competition_name, exactly as performance_log does.
  index("value_bet_log_league_slug_idx").on(table.leagueSlug),
  // The value-bet settlement sweep matches a specific event + market + selection.
  index("value_bet_log_event_id_idx").on(table.eventId),
  // Parallel writers must not log the same verified event/market/mode twice.
  uniqueIndex("value_bet_log_prematch_event_market_mode_uidx")
    .on(table.eventId, table.marketName, table.selection, table.rankingMode)
    .where(sql`is_pre_match = true`),
  index("value_bet_log_prematch_date_idx")
    .on(table.matchDate)
    .where(sql`is_pre_match = true`),
]);

export const savedSlips = pgTable("saved_slips", {
  id:              serial("id").primaryKey(),
  name:            text("name").notNull(),
  slipType:        text("slip_type").notNull(),  // highhit | value
  leagueSlug:      text("league_slug"),
  competitionName: text("competition_name"),     // human-readable, e.g. "Champions League"
  picks:           jsonb("picks").notNull(),
  combinedOdds:    real("combined_odds").notNull(),
  combinedProb:    real("combined_prob").notNull(),
  stake:           real("stake"),
  status:          text("status").notNull(),     // pending | won | lost | void
  /** Explicit ranking mode; nullable for legacy/manual slips and never guessed. */
  rankingMode:     text("ranking_mode"),
  // Only server-generated or exact-fixture-verified slips may enter mode reports.
  // Existing and arbitrary/manual legacy rows remain unverified by default.
  isPreMatch:      boolean("is_pre_match").notNull().default(false),
  // Atomic idempotency token for generated daily slips/accumulators.
  trackingKey:     text("tracking_key"),
  createdAt:       timestamp("created_at").defaultNow().notNull(),
}, (table) => [
  uniqueIndex("saved_slips_tracking_key_uidx")
    .on(table.trackingKey)
    .where(sql`tracking_key IS NOT NULL`),
  index("saved_slips_prematch_mode_created_idx")
    .on(table.rankingMode, table.createdAt)
    .where(sql`is_pre_match = true`),
]);

// ─── Settlement performance ──────────────────────────────────────────────────
// Immutable, idempotent audit records written when each tracked product settles.
export const accumulatorPerformance = pgTable("accumulator_performance", {
  id:           serial("id").primaryKey(),
  slipId:       integer("slip_id").notNull(),
  name:         text("name").notNull(),
  slipType:     text("slip_type").notNull(),
  totalLegs:    integer("total_legs").notNull(),
  wonLegs:      integer("won_legs").notNull(),
  lostLegs:     integer("lost_legs").notNull(),
  voidLegs:     integer("void_legs").notNull().default(0),
  combinedOdds: real("combined_odds").notNull(),
  stake:        real("stake").notNull().default(0),
  status:       text("status").notNull(),
  returnAmount: real("return_amount").notNull().default(0),
  pnl:          real("pnl").notNull().default(0),
  legResults:   jsonb("leg_results").notNull(),
  settledAt:    timestamp("settled_at").defaultNow().notNull(),
}, (table) => [uniqueIndex("accumulator_performance_slip_id_uidx").on(table.slipId)]);

export const dailyPickPerformance = pgTable("daily_pick_performance", {
  id:          serial("id").primaryKey(),
  dailyPickId: integer("daily_pick_id").notNull(),
  pickDate:    text("pick_date").notNull(),
  eventId:     text("event_id"),
  match:       text("match").notNull(),
  league:      text("league").notNull(),
  totalPicks:  integer("total_picks").notNull(),
  hits:        integer("hits").notNull(),
  misses:      integer("misses").notNull(),
  voids:       integer("voids").notNull().default(0),
  accuracy:    real("accuracy").notNull(),
  homeScore:   integer("home_score").notNull(),
  awayScore:   integer("away_score").notNull(),
  pickResults: jsonb("pick_results").notNull(),
  settledAt:   timestamp("settled_at").defaultNow().notNull(),
}, (table) => [uniqueIndex("daily_pick_performance_daily_pick_id_uidx").on(table.dailyPickId)]);

export const valueBetPerformance = pgTable("value_bet_performance", {
  id:           serial("id").primaryKey(),
  valueBetId:   integer("value_bet_id").notNull(),
  eventId:      text("event_id").notNull(),
  match:        text("match").notNull(),
  marketName:   text("market_name").notNull(),
  selection:    text("selection").notNull(),
  oracleProb:   real("oracle_prob").notNull(),
  bookOdds:     real("book_odds").notNull(),
  valueEdge:    real("value_edge").notNull(),
  stake:        real("stake").notNull(),
  outcome:      text("outcome").notNull(),
  actualReturn: real("actual_return").notNull(),
  pnl:          real("pnl").notNull(),
  settledAt:    timestamp("settled_at").defaultNow().notNull(),
}, (table) => [uniqueIndex("value_bet_performance_value_bet_id_uidx").on(table.valueBetId)]);

export type AccumulatorPerformanceRow = typeof accumulatorPerformance.$inferSelect;
export type DailyPickPerformanceRow = typeof dailyPickPerformance.$inferSelect;
export type ValueBetPerformanceRow = typeof valueBetPerformance.$inferSelect;

// ─── Value Accumulator (independent feature) ───────────────────────────────────
export const vaLegs = pgTable("va_legs", {
  id:                 serial("id").primaryKey(),
  scanId:             text("scan_id").notNull(),
  eventId:            text("event_id").notNull(),
  matchLabel:         text("match_label").notNull(),
  homeTeam:           text("home_team").notNull(),
  awayTeam:           text("away_team").notNull(),
  leagueSlug:         text("league_slug").notNull(),
  kickoff:            timestamp("kickoff", { withTimezone: true }).notNull(),
  market:             text("market").notNull(),
  selection:          text("selection").notNull(),
  statFamily:         text("stat_family").notNull(),
  modelProbability:   real("model_probability").notNull(),
  bookmakerOdds:      real("bookmaker_odds").notNull(),
  bookmakerName:      text("bookmaker_name").notNull(),
  impliedProbability: real("implied_probability").notNull(),
  ev:                 real("ev").notNull(),
  oddsAtBuild:        timestamp("odds_at_build", { withTimezone: true }).notNull(),
  scannedAt:          timestamp("scanned_at", { withTimezone: true }).defaultNow().notNull(),
  /** "real" = priced from The Odds API, "consensus" = Bzzoiro Consensus fallback. */
  oddsSource:         text("odds_source"),
});

export const vaTickets = pgTable("va_tickets", {
  id:                    serial("id").primaryKey(),
  scanId:                text("scan_id").notNull(),
  weekStart:             date("week_start").notNull(),
  legs:                  jsonb("legs").notNull(),
  combinedOdds:          real("combined_odds").notNull(),
  combinedProbability:   real("combined_probability").notNull(),
  independentProbability: numeric("independent_probability"),
  combinedEv:            real("combined_ev").notNull(),
  kellyScore:            real("kelly_score").notNull(),
  stakePercent:          real("stake_percent").notNull(),
  isRecommended:       boolean("is_recommended").notNull().default(false),
  isReferenceOnly:     boolean("is_reference_only").notNull().default(false),
  status:              text("status").notNull().default("pending"),
  settledAt:           timestamp("settled_at", { withTimezone: true }),
  createdAt:           timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  /** "real" | "consensus" | null — dominant odds source across the ticket's legs. */
  oddsSource:          text("odds_source"),
  /** How many of the ticket's legs are priced at real bookmaker odds. */
  realOddsCount:       integer("real_odds_count"),
});

export const vaScanLock = pgTable("va_scan_lock", {
  id:       serial("id").primaryKey(),
  lockedAt: timestamp("locked_at", { withTimezone: true }).defaultNow().notNull(),
  scanId:   text("scan_id").notNull(),
});

// Backtest history — isolated from live va_tickets / va_scan_lock.
export const vaBacktestRuns = pgTable("va_backtest_runs", {
  id:                serial("id").primaryKey(),
  runId:             text("run_id").notNull().unique(),
  status:            text("status"),
  startedAt:         timestamp("started_at").defaultNow().notNull(),
  completedAt:       timestamp("completed_at"),
  daysSimulated:     integer("days_simulated").notNull().default(0),
  matchesProcessed:  integer("matches_processed").notNull().default(0),
  ticketsBuilt:      integer("tickets_built").notNull().default(0),
  won:               integer("won").notNull().default(0),
  lost:              integer("lost").notNull().default(0),
  pending:           integer("pending").notNull().default(0),
  realisedRate:      numeric("realised_rate"),
  claimedAverage:    numeric("claimed_average"),
  edge:              numeric("edge"),
  error:             text("error"),
});

export const vaBacktestTickets = pgTable("va_backtest_tickets", {
  id:                     serial("id").primaryKey(),
  runId:                  text("run_id").notNull(),
  simulatedDay:           text("simulated_day").notNull(),
  weekStart:              text("week_start"),
  legs:                   jsonb("legs").notNull(),
  combinedOdds:           numeric("combined_odds").notNull(),
  combinedProbability:    numeric("combined_probability").notNull(),
  independentProbability: numeric("independent_probability"),
  combinedEv:             numeric("combined_ev"),
  kellyScore:             numeric("kelly_score"),
  stakePercent:           numeric("stake_percent"),
  realOddsCount:          integer("real_odds_count"),
  status:                 text("status").notNull(),
  settledAt:              timestamp("settled_at"),
  createdAt:              timestamp("created_at").defaultNow().notNull(),
});

export const marketStats = pgTable("market_stats", {
  marketKey:   text("market_key").primaryKey(),
  family:      text("family").notNull(),
  n:           integer("n").notNull(),
  /** Only validated pre-kickoff prediction snapshots may influence live corrections. */
  isPreMatch:  boolean("is_pre_match").notNull().default(false),
  claimedSum:  numeric("claimed_sum").notNull(),
  realisedSum: numeric("realised_sum").notNull(),
  lastUpdated: timestamp("last_updated").defaultNow().notNull(),
});

export type MarketStatRow = typeof marketStats.$inferSelect;
export type NewMarketStat = typeof marketStats.$inferInsert;

// ─── The Odds API league cache (quota protection) ─────────────────────────────
// The Odds API free tier allows 500 requests/month. ONE request returns every
// fixture of a league, so the Value Accumulator scanner calls it at most once
// per league per 12h and reuses the parsed rows for every fixture of that
// league in every scan inside the TTL. Failures are never cached (see
// src/lib/va/realOddsFetcher.ts).
export const leagueOddsCache = pgTable("league_odds_cache", {
  leagueSlug:   text("league_slug").primaryKey(),
  sportKey:     text("sport_key").notNull(),
  responseJson: jsonb("response_json").notNull(),
  fetchedAt:    timestamp("fetched_at", { withTimezone: true }).defaultNow().notNull(),
  expiresAt:    timestamp("expires_at", { withTimezone: true }).notNull(),
});

export type LeagueOddsCacheRow = typeof leagueOddsCache.$inferSelect;
export type NewLeagueOddsCache = typeof leagueOddsCache.$inferInsert;

// ─── First 5 Minutes response cache ───────────────────────────────────────────
// Persists the First 5 Minutes scan response so it survives dev-server
// restarts. TTL = one hour for published scans (empty scans use a five-minute
// recovery window): subsequent requests can reuse this single row ('default')
// across a restart without keeping live fixture data stale for a full day.
// Written fail-soft only after a successful scan (see
// src/app/api/first-5-minutes/route.ts).
export const first5Cache = pgTable("first5_cache", {
  id:           serial("id").primaryKey(),
  cacheKey:     text("cache_key").notNull().unique(), // 'default'
  responseJson: jsonb("response_json").notNull(),
  generatedAt:  timestamp("generated_at").defaultNow().notNull(),
  expiresAt:    timestamp("expires_at").notNull(),
});

export type First5CacheRow = typeof first5Cache.$inferSelect;
export type NewFirst5Cache = typeof first5Cache.$inferInsert;

// ─── Team xG cache (persistent rolling averages) ───────────────────────────────
// Bzzoiro rolling team xG is expensive: one average walks the team's last five
// finished matches with a separate HTTP call each (~6 calls per team, ~12 per
// fixture). The First 5 Minutes scan needs both teams of every fixture, so a
// cold scan queues at Bzzoiro and fixtures blow their per-fixture ceiling.
//
// This table keeps the computed average per team and the date of that team's
// next scheduled match. The row stays valid until that match kicks off — i.e.
// while now() < next_match_at — so the average is recomputed exactly when the
// team has played again, never on a timer. next_match_at NULL (nothing
// scheduled / provider unavailable) is never treated as a hit.
//
// based_on_through_at records the most recent finished match the average
// covered (provenance only — nothing is published from it); updated_at is the
// row's own refresh stamp. Read/write are fail-soft in the route: a database
// problem falls back to the live Bzzoiro path and never breaks the feed.
export const teamXgCache = pgTable("team_xg_cache", {
  teamId:           integer("team_id").primaryKey(),
  xgFor:            numeric("xg_for").notNull(),
  xgAgainst:        numeric("xg_against").notNull(),
  samples:          integer("samples").notNull(),
  basedOnThroughAt: timestamp("based_on_through_at").notNull(),
  nextMatchAt:      timestamp("next_match_at"),
  updatedAt:        timestamp("updated_at").defaultNow().notNull(),
});

export type TeamXgCacheRow = typeof teamXgCache.$inferSelect;
export type NewTeamXgCache = typeof teamXgCache.$inferInsert;

// ─── Legacy aliases (kept for backward compat with older routes) ───────────────
/** @deprecated use `bankroll` */
export const bankrollEntries = bankroll;
/** @deprecated use `userSettings` */
export const authSettings = userSettings;
/** @deprecated use `performanceLog` */
export const performanceRecords = performanceLog;

export const v4Predictions = pgTable("v4_predictions", {
  id:          serial("id").primaryKey(),
  matchweek:   text("matchweek").notNull(),
  fixtures:    jsonb("fixtures").notNull(),
  predictions: jsonb("predictions").notNull(),
  actuals:     jsonb("actuals"),
  totalScore:  integer("total_score"),
  createdAt:   timestamp("created_at").defaultNow().notNull(),
});
export type V4PredictionRow = typeof v4Predictions.$inferSelect;

// ─── V8 causal slate versions ───────────────────────────────────────────────
// Append-only, shared prediction snapshots. The payload contains the exact V8
// rows, same-book market provenance, and causal observation timestamps. Live
// quote checks never update this table. A separate immutable trigger prevents
// a deployed writer from rewriting an already-published slate.
export const v8CausalSnapshots = pgTable("v8_causal_snapshots", {
  id:               serial("id").primaryKey(),
  snapshotKey:      text("snapshot_key").notNull(),
  season:           text("season").notNull(),
  matchweek:        integer("matchweek").notNull(),
  leagueSlug:       text("league_slug").notNull(),
  generatedAt:      timestamp("generated_at", { withTimezone: true }).notNull(),
  earliestKickoffAt: timestamp("earliest_kickoff_at", { withTimezone: true }).notNull(),
  cutoffAt:         timestamp("cutoff_at", { withTimezone: true }).notNull(),
  payload:          jsonb("payload").notNull(),
  quoteProvenance:  jsonb("quote_provenance"),
  createdAt:        timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (table) => [
  uniqueIndex("v8_causal_snapshots_key_generated_uidx").on(table.snapshotKey, table.generatedAt),
  index("v8_causal_snapshots_key_idx").on(table.snapshotKey, table.generatedAt),
  check("v8_causal_snapshots_cutoff_check", sql`${table.generatedAt} < ${table.cutoffAt}`),
  check("v8_causal_snapshots_lock_check", sql`${table.cutoffAt} = ${table.earliestKickoffAt} - interval '1 hour'`),
]);
export type V8CausalSnapshotRow = typeof v8CausalSnapshots.$inferSelect;

/** Insert shape for value_bet_log (used by the batched /api/match writer). */
export type NewValueBet = typeof valueBetLog.$inferInsert;
