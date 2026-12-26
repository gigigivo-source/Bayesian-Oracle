// Server-only xG adapter for V5.
//
// V5 must not mistake the V4 goals-based attack/defence lambda for xG. This
// adapter reads the canonical engine inputs and accepts only source-backed xG
// values. Shot proxies and league anchors are not silently promoted to xG.

import type { FixtureLite } from "@/lib/espn";
import { loadRealEngineInputs, type RealEngineInputs } from "@/lib/engine";
import { resolveRealXg, type ResolvedXg } from "@/lib/engine/realLambdas";
import type { XgPair } from "./v4-predictor";

function finiteXg(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Read the canonical home.xg / away.xg pair without inventing missing values. */
export function v5XgFromCanonicalStats(inputs: RealEngineInputs): XgPair | null {
  const home = inputs.stats?.home.xg;
  const away = inputs.stats?.away.xg;
  return finiteXg(home) && finiteXg(away) ? [home, away] : null;
}

/** Accept only resolved source-reported xG, never anchor/proxy estimates. */
export function v5XgFromResolvedXg(resolved: ResolvedXg): XgPair | null {
  const usableSource = (source: string) => source !== "anchor" && source !== "proxy";
  if (
    finiteXg(resolved.realHomeXG) && finiteXg(resolved.realAwayXG) &&
    usableSource(resolved.homeXgSource) && usableSource(resolved.awayXgSource)
  ) {
    return [resolved.realHomeXG, resolved.realAwayXG];
  }
  return null;
}

/**
 * Resolve one future pre-match fixture's xG through the same engine input
 * loader used by the match API. Post-match and already-started fixtures are
 * rejected so current-match stats cannot leak into a forecast. Explicit
 * summary/canonical/enrichment xG is accepted; anchor and shot-proxy estimates
 * are deliberately rejected.
 */
export async function resolveV5XgForFixture(
  fixture: FixtureLite,
  now: Date = new Date(),
): Promise<XgPair | null> {
  const kickoffMs = Date.parse(fixture.date);
  if (fixture.state !== "pre" || !Number.isFinite(kickoffMs) ||
      !Number.isFinite(now.getTime()) || kickoffMs <= now.getTime()) return null;
  try {
    const inputs = await loadRealEngineInputs(fixture);
    const canonical = v5XgFromCanonicalStats(inputs);
    if (canonical) return canonical;

    const resolved = resolveRealXg(null, inputs.stats, inputs.profiles);
    return v5XgFromResolvedXg(resolved);
  } catch {
    return null;
  }
}

/** Resolve a slate concurrently; each fixture remains independently auditable. */
export async function resolveV5SlateXg(
  fixtures: readonly FixtureLite[],
  now: Date = new Date(),
): Promise<(XgPair | null)[]> {
  return Promise.all(fixtures.map((fixture) => resolveV5XgForFixture(fixture, now)));
}
