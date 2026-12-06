import type { RealMarketPrice } from "../data/matchEnrichment";
import type { Market } from "./types";

interface PriceTarget {
  market: "h2h" | "totals" | "corners" | "btts" | "double_chance" | "draw_no_bet";
  selection: string;
  line: number | null;
}

function words(value: string): string[] {
  return value
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter((word) => word.length > 0 && !["fc", "cf", "sc", "afc", "the"].includes(word));
}

function containsTeam(text: string, team: string): boolean {
  const haystack = words(text);
  const needle = words(team);
  if (!needle.length || needle.length > haystack.length) return false;
  return haystack.some((_, start) => needle.every((word, offset) => haystack[start + offset] === word));
}

function teamSide(value: string, homeName: string, awayName: string): "home" | "away" | "draw" | null {
  const normalized = words(value).join("");
  if (normalized === "draw" || normalized === "x") return "draw";
  if (normalized === "home" || normalized === "1" || normalized === "homewin") return "home";
  if (normalized === "away" || normalized === "2" || normalized === "awaywin") return "away";
  const home = containsTeam(value, homeName);
  const away = containsTeam(value, awayName);
  if (home !== away) return home ? "home" : "away";
  return null;
}

function doubleChanceSelection(value: string, homeName: string, awayName: string): string | null {
  const compact = words(value).join("");
  if (/^(?:1x|homeordraw)$/.test(compact)) return "home_draw";
  if (/^(?:12|1\/2|homeoraway)$/.test(compact)) return "home_away";
  if (/^(?:x2|draworaway)$/.test(compact)) return "draw_away";

  const side = teamSide(value, homeName, awayName);
  const draw = /\bdraw\b|\bx\b/i.test(value);
  const home = side === "home" || /\bhome\b/i.test(value) || containsTeam(value, homeName);
  const away = side === "away" || /\baway\b/i.test(value) || containsTeam(value, awayName);
  if (home && draw && !away) return "home_draw";
  if (home && away && !draw) return "home_away";
  if (draw && away && !home) return "draw_away";
  return null;
}

function priceMarketKind(label: string): PriceTarget["market"] | null {
  const compact = words(label).join("");
  if (["h2h", "1x2", "matchwinner", "matchresult", "moneyline"].includes(compact)) return "h2h";
  if (/btts|bothteams(?:to)?score/.test(compact)) return "btts";
  if (/doublechance|^dc$/.test(compact)) return "double_chance";
  if (/drawnobet|^dnb$/.test(compact)) return "draw_no_bet";
  if (compact === "totals" || /^(?:overunder\d+|goalsoverunder\d*|totalgoals\d*)$/.test(compact)) return "totals";
  if (["totalcorners", "corners"].includes(compact)) return "corners";
  return null;
}

function targetForMarket(market: Market, homeName: string, awayName: string): PriceTarget | null {
  const name = market.name.toLowerCase();
  if (name.includes("double chance")) {
    const selection = doubleChanceSelection(market.selection, homeName, awayName);
    return selection ? { market: "double_chance", selection, line: null } : null;
  }
  if (name.includes("draw no bet")) {
    const selection = teamSide(market.selection, homeName, awayName);
    return selection && selection !== "draw" ? { market: "draw_no_bet", selection, line: null } : null;
  }
  if (name.includes("match result")) {
    const selection = teamSide(market.selection, homeName, awayName);
    return selection ? { market: "h2h", selection, line: null } : null;
  }
  if (/both teams to score|btts/i.test(market.name)) {
    const selection = /^yes\b/i.test(market.selection) ? "yes" : /^no\b/i.test(market.selection) ? "no" : null;
    return selection ? { market: "btts", selection, line: null } : null;
  }
  if (/^total goals o\/u\b/i.test(market.name)) {
    const lineText = market.name.match(/o\/u\s+(\d+(?:\.\d+)?)/i)?.[1];
    const line = lineText === undefined ? null : Number(lineText);
    const selection = /^over\b/i.test(market.selection) ? "over" : /^under\b/i.test(market.selection) ? "under" : null;
    return line !== null && Number.isFinite(line) && selection
      ? { market: "totals", selection, line }
      : null;
  }
  if (/^total corners o\/u\b/i.test(market.name)) {
    const lineText = market.name.match(/o\/u\s+(\d+(?:\.\d+)?)/i)?.[1];
    const line = lineText === undefined ? null : Number(lineText);
    const selection = /^over\b/i.test(market.selection) ? "over" : /^under\b/i.test(market.selection) ? "under" : null;
    return line !== null && Number.isFinite(line) && selection
      ? { market: "corners", selection, line }
      : null;
  }
  return null;
}

function selectionForPrice(
  price: RealMarketPrice,
  market: PriceTarget["market"],
  homeName: string,
  awayName: string,
): string | null {
  if (market === "h2h" || market === "draw_no_bet") {
    const side = teamSide(price.selection, homeName, awayName);
    return market === "draw_no_bet" && side === "draw" ? null : side;
  }
  if (market === "double_chance") return doubleChanceSelection(price.selection, homeName, awayName);
  if (market === "btts") {
    const selection = words(price.selection).join("");
    return selection === "yes" ? "yes" : selection === "no" ? "no" : null;
  }
  const selection = words(price.selection).join("");
  return selection.startsWith("over") ? "over" : selection.startsWith("under") ? "under" : null;
}

function round(value: number, decimals: number): number {
  return Number(value.toFixed(decimals));
}

/**
 * Attach only quotes that came from an actual odds feed. Unpriced markets keep
 * `marketOdds`, `valueEdge`, and `kelly` absent; no margin or price is invented.
 */
export function applyRealMarketPrices(
  markets: Market[],
  prices: readonly RealMarketPrice[] | null | undefined,
  homeName: string,
  awayName: string,
): number {
  let matched = 0;
  for (const market of markets) {
    delete market.marketOdds;
    delete market.marketOddsSource;
    delete market.marketOddsBookmaker;
    delete market.valueEdge;
    delete market.kelly;

    const target = targetForMarket(market, homeName, awayName);
    if (!target) continue;
    const candidates = (prices ?? []).filter((price) => {
      if (!Number.isFinite(price.decimalOdds) || price.decimalOdds <= 1) return false;
      if (priceMarketKind(price.marketLabel) !== target.market) return false;
      const selected = selectionForPrice(price, target.market, homeName, awayName);
      if (selected !== target.selection) return false;
      if (target.line === null) return price.line === null;
      return price.line !== null && Math.abs(price.line - target.line) < 0.001;
    });
    candidates.sort((a, b) => b.decimalOdds - a.decimalOdds);
    const quote = candidates[0];
    if (!quote) continue;

    market.marketOdds = quote.decimalOdds;
    market.marketOddsSource = quote.source;
    if (quote.bookmaker) market.marketOddsBookmaker = quote.bookmaker;
    const implied = 1 / quote.decimalOdds;
    market.valueEdge = round(market.hitRate - implied, 4);
    const profitOdds = quote.decimalOdds - 1;
    const rawKelly = (profitOdds * market.hitRate - (1 - market.hitRate)) / profitOdds;
    market.kelly = round(Math.max(0, Math.min(rawKelly, 0.25)), 4);
    matched++;
  }
  return matched;
}
