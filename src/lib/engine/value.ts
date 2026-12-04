// ĞIGI GIVØ — Value Detection Engine & Kelly Criterion Staking
import type { Market } from "./types";

// ─── Odds utilities ───────────────────────────────────────────────────────────

/** Convert American moneyline odds to decimal odds */
export function mlToDecimal(ml: number): number {
  if (ml > 0) return ml / 100 + 1;
  return 100 / Math.abs(ml) + 1;
}

/** Convert American moneyline to implied probability (no vig removal) */
export function mlToImpliedProb(ml: number): number {
  if (ml > 0) return 100 / (ml + 100);
  return Math.abs(ml) / (Math.abs(ml) + 100);
}

/** Remove vig from a two-way market to get fair probabilities */
export function devig(prob1: number, prob2: number): [number, number] {
  const total = prob1 + prob2;
  return [prob1 / total, prob2 / total];
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface BookmakerOdds {
  provider:       string;
  homeML?:        number;
  drawML?:        number;
  awayML?:        number;
  overUnder?:     number;
  overOdds?:      number;   // American ML for Over
  underOdds?:     number;   // American ML for Under
  spreadHome?:    number;   // American ML for home spread
  spreadAway?:    number;   // American ML for away spread
  spreadLine?:    number;   // e.g. -2.5
  // Opening odds for CLV tracking
  openHomeML?:    number;
  openAwayML?:    number;
  openDrawML?:    number;
  openOverOdds?:  number;
  openUnderOdds?: number;
}

export interface ValueBet {
  market:                 Market;
  oracleProbability:      number;  // our calibrated probability
  bookImpliedProbability: number;  // 1/decimal — the breakeven the bet must clear
  /**
   * Vig-free (de-vigged) probability for the same selection, when a
   * complement exists in the feed (Over/Under or full 1X2). This is the
   * bookmaker's true opinion of the outcome, with its margin removed.
   *
   * It is NOT the value gate. +EV requires `p_model > 1/decimal`, because
   * expected profit on a unit stake is `p*(decimal-1) - (1-p)` = `p*decimal - 1`,
   * which is positive only when `p > 1/decimal`. Gating on the de-vigged
   * probability instead would surface bets that lose money — see the worked
   * table in this function's body. Reported alongside so the UI can show how
   * much of the "edge" is margin alone.
   */
  bookFairProbability?: number;
  valueEdge:              number;  // oracle − book (positive = value)
  bookDecimalOdds:        number;  // what the bookmaker pays
  kellyStake:             number;  // optimal stake as fraction of bankroll
  expectedROI:            number;  // expected return per unit staked
  clvDirection:           "STEAM" | "DRIFT" | "STABLE" | null;
  provider:               string;
}

// ─── Main value-finder ────────────────────────────────────────────────────────

/** Find value bets: markets where oracle probability > bookmaker implied probability */
export function findValueBets(
  markets:  Market[],
  odds:     BookmakerOdds | null,
  homeName: string,
  awayName: string,
): ValueBet[] {
  if (!odds) return [];

  const valueBets: ValueBet[] = [];

  for (const m of markets) {
    if (m.rejected) continue;

    let bookOddsML:  number | null = null;
    let bookImplied  = 0;
    let clv: ValueBet["clvDirection"] = null;
    /** De-vigged complement pair for this market, when the feed carries one. */
    let fairPair: [number, number] | null = null;
    let fairMine: 0 | 1 = 0;

    // ── Match market to bookmaker odds line ─────────────────────────────────

    // Total Goals O/U
    if (
      m.name.includes("Total Goals O/U") &&
      odds.overUnder &&
      odds.overOdds !== undefined &&
      odds.underOdds !== undefined
    ) {
      const line = parseFloat(m.name.split("O/U ")[1]);
      if (Math.abs(line - (odds.overUnder ?? 0)) < 0.01) {
        // A two-way total has an exact complement, so the margin is removable.
        const pOver  = mlToImpliedProb(odds.overOdds);
        const pUnder = mlToImpliedProb(odds.underOdds);
        fairPair = devig(pOver, pUnder);
        fairMine = m.selection.startsWith("Over") ? 0 : 1;
        if (m.selection.startsWith("Over")) {
          bookOddsML = odds.overOdds;
          if (odds.openOverOdds) {
            const d = mlToDecimal(odds.overOdds);
            const od = mlToDecimal(odds.openOverOdds);
            clv = d < od ? "STEAM" : d > od ? "DRIFT" : "STABLE";
          }
        } else {
          bookOddsML = odds.underOdds;
          if (odds.openUnderOdds) {
            const d = mlToDecimal(odds.underOdds);
            const od = mlToDecimal(odds.openUnderOdds);
            clv = d < od ? "STEAM" : d > od ? "DRIFT" : "STABLE";
          }
        }
      }
    }

    // Match Result / Double Chance
    else if (m.name.startsWith("Match Result") || m.name.includes("Double Chance")) {
      if ((m.selection.includes(homeName) || m.selection.includes("Home")) && odds.homeML) {
        bookOddsML = odds.homeML;
        if (odds.openHomeML)
          clv = mlToDecimal(odds.homeML) < mlToDecimal(odds.openHomeML) ? "STEAM" : "DRIFT";
      } else if (m.selection === "Draw" && odds.drawML) {
        bookOddsML = odds.drawML;
      } else if ((m.selection.includes(awayName) || m.selection.includes("Away")) && odds.awayML) {
        bookOddsML = odds.awayML;
        if (odds.openAwayML)
          clv = mlToDecimal(odds.awayML) < mlToDecimal(odds.openAwayML) ? "STEAM" : "DRIFT";
      }

      // De-vig the 1X2 triple once, for both single-market display and DC.
      if (odds.homeML && odds.drawML && odds.awayML) {
        const pH = mlToImpliedProb(odds.homeML);
        const pD = mlToImpliedProb(odds.drawML);
        const pA = mlToImpliedProb(odds.awayML);
        const tot = pH + pD + pA;
        const fairH = pH / tot, fairD = pD / tot, fairA = pA / tot;
        // Only the three mutually exclusive outcomes can be de-vigged together.
        if (m.selection === "Draw" || m.selection.includes("Draw")) {
          fairPair = [fairD, fairD];
          fairMine = 0;
        } else if (m.selection.includes(homeName) || m.selection.includes("Home")) {
          fairPair = [fairH, fairH];
          fairMine = 0;
        } else if (m.selection.includes(awayName) || m.selection.includes("Away")) {
          fairPair = [fairA, fairA];
          fairMine = 0;
        }
      }

      // Double Chance: derive implied prob from de-vigged 1X2 components
      if (m.name.includes("Double Chance") && odds.homeML && odds.drawML && odds.awayML) {
        const pH = mlToImpliedProb(odds.homeML);
        const pD = mlToImpliedProb(odds.drawML);
        const pA = mlToImpliedProb(odds.awayML);
        const tot = pH + pD + pA;
        const fairH = pH / tot, fairD = pD / tot, fairA = pA / tot;

        const pushDc = (implied: number) => {
          const dcDecimal = 1 / implied;
          const edge      = m.hitRate - implied;
          const b         = dcDecimal - 1;
          const kelly     = Math.max(0, Math.min(b > 0 ? (b * m.hitRate - (1 - m.hitRate)) / b : 0, 0.25));
          valueBets.push({
            market: m, oracleProbability: m.hitRate, bookImpliedProbability: implied,
            valueEdge: edge, bookDecimalOdds: dcDecimal, kellyStake: kelly,
            expectedROI: m.hitRate * (dcDecimal - 1) - (1 - m.hitRate),
            clvDirection: null, provider: odds.provider ?? "Unknown",
          });
        };

        if      (m.name.includes("1X")) pushDc(fairH + fairD);
        else if (m.name.includes("X2")) pushDc(fairD + fairA);
        else if (m.name.includes("12")) pushDc(fairH + fairA);
        continue;
      }
    }

    // ── Compute edge & Kelly ────────────────────────────────────────────────
    //
    // NO SYNTHETIC FALLBACK. This block used to invent a "market" price from
    // the model's own hit-rate:
    //
    //     marketBelief = 0.5 + (hitRate - 0.5) * 0.88
    //
    // ...then compare the model's probability against it and call the gap
    // "value". That is circular by construction: the price being beaten was
    // generated by the thing doing the beating. It also meant every pick above
    // ~83% confidence automatically cleared the 3% threshold, so the filter
    // selected for model confidence while claiming to select for market
    // disagreement. No market was ever consulted.
    //
    // Value is now only computed against a REAL bookmaker price. Markets
    // without one are skipped and counted, so the caller can say "no market
    // data" instead of showing manufactured value.
    if (bookOddsML === null) continue;

    const bookDecimal: number = mlToDecimal(bookOddsML);
    bookImplied = 1 / bookDecimal; // raw implied (includes vig)

    /**
     * WHY THE GATE IS THE RAW IMPLIED PROBABILITY, NOT THE DE-VIGGED ONE
     *
     * Expected profit on a unit stake is
     *     EV = p*(decimal-1) - (1-p) = p*decimal - 1
     * so EV > 0  <=>  p > 1/decimal — the raw, vig-inclusive implied
     * probability. That is arithmetic, not a modelling choice.
     *
     * De-vigging answers a different question ("what does the book think the
     * true probability is?"). Gating on it would admit bets that lose money.
     * Worked example, Home -150 / Away +130:
     *
     *     decimal     = 1.666667
     *     raw implied = 0.600000   <- breakeven
     *     de-vigged   = 0.579832   <- book's true opinion
     *
     *     p_model   EV        raw gate   devig gate
     *     0.585     -0.0250   reject     PASS   <- -EV bet surfaced
     *     0.590     -0.0167   reject     PASS   <- -EV bet surfaced
     *     0.595     -0.0083   reject     PASS   <- -EV bet surfaced
     *     0.600     -0.0000   reject     PASS   <- -EV bet surfaced
     *     0.605     +0.0083   PASS       PASS
     *
     * Every row that de-vigging would add loses money. The gate stays on
     * `bookImplied`; the de-vigged figure is carried separately as
     * `bookFairProbability` so the UI can show how much of the apparent edge
     * is just the bookmaker's margin.
     */
    const oracleProb = m.hitRate;
    const edge       = oracleProb - bookImplied;
    if (edge <= 0) continue;

    // Kelly Criterion: f* = (bp − q) / b
    const b      = bookDecimal - 1;
    const p      = oracleProb;
    const q      = 1 - p;
    const kelly  = Math.max(0, Math.min(b > 0 ? (b * p - q) / b : 0, 0.25));
    const expROI = p * (bookDecimal - 1) - q;

    valueBets.push({
      market:                 m,
      oracleProbability:      oracleProb,
      bookImpliedProbability: bookImplied,
      valueEdge:              edge,
      ...(fairPair ? { bookFairProbability: fairPair[fairMine] } : {}),
      bookDecimalOdds:        bookDecimal,
      kellyStake:             kelly,
      expectedROI:            expROI,
      clvDirection:           clv,
      provider:               odds.provider ?? "Unknown",
    });
  }

  // Sort by edge descending
  return valueBets.sort((a, b) => b.valueEdge - a.valueEdge);
}
