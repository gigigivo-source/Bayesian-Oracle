import { LEAGUE_MAP } from "@/lib/leagues";
import { fetchTheOddsApiBookPrices } from "@/lib/theOddsApiMarket";

export const dynamic = "force-dynamic";

const ESPN_BASE = "https://site.api.espn.com/apis/site/v2/sports/soccer";

function mlToDecimal(ml: number): number {
  if (ml > 0) return ml / 100 + 1;
  return 100 / Math.abs(ml) + 1;
}

// ─── ESPN pickcenter types ────────────────────────────────────────────────────

interface EspnOddsEntry {
  odds:  string;
  line?: string;
}

interface EspnPickcenter {
  provider?:  { name?: string };
  overUnder?: number;
  moneyline?: {
    home?: { close?: EspnOddsEntry };
    draw?: { close?: EspnOddsEntry };
    away?: { close?: EspnOddsEntry };
  };
  total?: {
    over?:  { close?: EspnOddsEntry };
    under?: { close?: EspnOddsEntry };
  };
}

interface EspnSummaryPickcenter {
  pickcenter?: EspnPickcenter[];
}

// ─── Output types ─────────────────────────────────────────────────────────────

interface OddsLine {
  provider: string;
  homeOdds: number;
  drawOdds: number;
  awayOdds: number;
  overUnder?: number;
  overOdds?:  number;
  underOdds?: number;
}

// ─── Route ────────────────────────────────────────────────────────────────────

export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const league  = searchParams.get("league");
  const eventId = searchParams.get("event");
  const home    = searchParams.get("home") ?? "";
  const away    = searchParams.get("away") ?? "";
  const date    = searchParams.get("date") ?? new Date().toISOString();
  // Validate league if provided
  if (league && !LEAGUE_MAP[league]) {
    return Response.json({ error: "Unknown league slug." }, { status: 400 });
  }

  const lines: OddsLine[] = [];

  // ── Layer 1: ESPN pickcenter (keep the feed's named provider when present) ───
  if (league && eventId) {
    try {
      const res = await fetch(`${ESPN_BASE}/${league}/summary?event=${eventId}`, {
        next: { revalidate: 300 },
      });
      if (res.ok) {
        const data = await res.json() as EspnSummaryPickcenter;
        const pc   = data.pickcenter?.[0];
        if (pc?.moneyline?.home?.close?.odds) {
          const ml    = pc.moneyline;
          const total = pc.total;
          lines.push({
            provider: pc.provider?.name ?? "ESPN",
            homeOdds: mlToDecimal(Number(ml.home?.close?.odds)),
            drawOdds: ml?.draw?.close?.odds ? mlToDecimal(Number(ml.draw.close.odds)) : 0,
            awayOdds: ml?.away?.close?.odds ? mlToDecimal(Number(ml.away.close.odds)) : 0,
            overUnder: pc.overUnder,
            overOdds:  total?.over?.close?.odds  ? mlToDecimal(Number(total.over.close.odds))  : undefined,
            underOdds: total?.under?.close?.odds ? mlToDecimal(Number(total.under.close.odds)) : undefined,
          });
        }
      }
    } catch { /* skip — not all fixtures have pickcenter */ }
  }

  // ── Layer 2: The Odds API's quota-cached free-tier 1X2 prices ────────────────
  if (league && home && away) {
    try {
      const bookPrices = await fetchTheOddsApiBookPrices(league, home, away, date);
      for (const price of bookPrices) {
        if (lines.some((line) => line.provider.toLowerCase() === price.bookmaker.toLowerCase())) continue;
        lines.push({
          provider: price.bookmaker,
          homeOdds: price.home,
          drawOdds: price.draw,
          awayOdds: price.away,
        });
      }
    } catch { /* The Odds API is optional — retain any ESPN line */ }
  }

  // ── Best available odds ───────────────────────────────────────────────────────
  const positiveHome = lines.map((l) => l.homeOdds).filter((o) => o > 1);
  const positiveDraw = lines.map((l) => l.drawOdds).filter((o) => o > 1);
  const positiveAway = lines.map((l) => l.awayOdds).filter((o) => o > 1);

  const bestHome = positiveHome.length > 0 ? Math.max(...positiveHome) : 0;
  const bestDraw = positiveDraw.length > 0 ? Math.max(...positiveDraw) : 0;
  const bestAway = positiveAway.length > 0 ? Math.max(...positiveAway) : 0;

  const providers = [...new Set(lines.map((l) => l.provider))];

  return Response.json({
    lines,
    bestOdds:             { home: bestHome, draw: bestDraw, away: bestAway },
    providers,
    count:                lines.length,
    hasMultipleProviders: providers.length > 1,
  });
}
