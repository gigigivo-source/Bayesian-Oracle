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
  /** Direct decimal quotes; never synthesized from 1X2 prices. */
  doubleChance?:  Partial<Record<"1X" | "12" | "X2", number>>;
  /** Source for the direct Double Chance quotes when it differs from `provider`. */
  doubleChanceProvider?: string;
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
  bookImpliedProbability: number;  // raw implied probability from the matched bookmaker quote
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

    // Double Chance is a distinct bookmaker market. 1X2 prices cannot be
    // used to reconstruct its executable quote: DC margin allocation and
    // market-specific pricing are not determined by the three 1X2 prices.
    if (m.name.includes("Double Chance")) {
      const dcKey = m.name.includes("1X") ? "1X" : m.name.includes("X2") ? "X2" : m.name.includes("12") ? "12" : null;
      const dcDecimal = dcKey ? odds.doubleChance?.[dcKey] : undefined;
      if (typeof dcDecimal === "number" && Number.isFinite(dcDecimal) && dcDecimal > 1) {
        const implied = 1 / dcDecimal;
        const edge = m.hitRate - implied;
        if (edge > 0) {
          const b = dcDecimal - 1;
          const kelly = Math.max(0, Math.min(b > 0 ? (b * m.hitRate - (1 - m.hitRate)) / b : 0, 0.25));
          valueBets.push({
            market: m,
            oracleProbability: m.hitRate,
            bookImpliedProbability: implied,
            valueEdge: edge,
            bookDecimalOdds: dcDecimal,
            kellyStake: kelly,
            expectedROI: m.hitRate * (dcDecimal - 1) - (1 - m.hitRate),
            clvDirection: null,
            provider: odds.doubleChanceProvider ?? odds.provider ?? "Unknown",
          });
        }
      }
      // Without a direct market-specific quote, omit it; never fall through to
      // a Home/Draw/Away price or a de-vigged synthetic DC price.
      continue;
    }

    // Match Result
    else if (m.name.startsWith("Match Result")) {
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
