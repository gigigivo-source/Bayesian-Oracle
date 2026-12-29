import { isExecutableBookmakerName } from "./bookmakerIdentity";
import type { V6LiveMarket } from "./v6-predictor-server";
import type { V8LiveInput } from "./v8-predictor-server";

/**
 * The frozen V8 feature vector has ten team observations (five metrics for
 * each side). A live input also retains the market receipt time, so a complete
 * live causal audit contains eleven timestamps. Do not confuse this with the
 * legacy rolling-form table: V8 does not consume that table.
 */
export const V8_CAUSAL_FEATURE_OBSERVATION_COUNT = 10;
export const V8_LIVE_CAUSAL_AUDIT_COUNT = V8_CAUSAL_FEATURE_OBSERVATION_COUNT + 1;

const LIVE_MARKET_TIMESTAMP_BASIS = "client-observed-response";
const FEATURE_BINDING_EPSILON = 1e-9;

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

/** De-vig a complete decimal 1X2 line using the V6/V8 market-integrity rule. */
export function normalizedV8MarketProbabilities(
  home: number,
  draw: number,
  away: number,
): [number, number, number] | null {
  if (![home, draw, away].every((odd) => finite(odd) && odd > 1)) return null;
  const inverse: [number, number, number] = [1 / home, 1 / draw, 1 / away];
  const overround = inverse[0] + inverse[1] + inverse[2];
  if (!Number.isFinite(overround) || overround <= 1 || overround > 1.30) return null;
  return [inverse[0] / overround, inverse[1] / overround, inverse[2] / overround];
}

/**
 * Validate the market provenance at every V8 boundary, not just in the provider
 * adapter. In particular, a consensus/feed label, a partial line, or probabilities
 * that do not belong to the frozen odds cannot be used to publish a pick.
 */
export function validV8MarketProvenance(value: unknown): value is V6LiveMarket {
  if (!value || typeof value !== "object") return false;
  const market = value as Partial<V6LiveMarket>;
  if (!isExecutableBookmakerName(market.bookmaker)) return false;
  if (market.bookmaker !== market.bookmaker.trim() ||
      market.timestampBasis !== LIVE_MARKET_TIMESTAMP_BASIS ||
      !validTimestamp(market.observedAt) ||
      ![market.home, market.draw, market.away].every((odd) => finite(odd) && odd > 1)) {
    return false;
  }
  const home = market.home!;
  const draw = market.draw!;
  const away = market.away!;
  if (!Array.isArray(market.probabilities) || market.probabilities.length !== 3 ||
      !market.probabilities.every((probability) =>
        finite(probability) && probability > 0 && probability <= 1)) {
    return false;
  }
  const sum = market.probabilities.reduce((total, probability) => total + probability, 0);
  if (Math.abs(sum - 1) >= 1e-6) return false;
  const overround = 1 / home + 1 / draw + 1 / away;
  if (!finite(market.overround) || Math.abs(market.overround - overround) >= 1e-6) {
    return false;
  }
  const expected = normalizedV8MarketProbabilities(home, draw, away);
  return expected !== null && expected.every((probability, index) =>
    Math.abs(probability - market.probabilities![index]!) < 1e-6
  );
}

/**
 * Check the retained live causal audit. The timestamps are not a substitute for
 * the provider audit performed by `v8LiveInputFromResolved`; this check prevents
 * a market-only or otherwise incomplete input from being published by a caller
 * that accidentally bypasses that boundary.
 */
export function validV8CausalObservationTimes(
  value: unknown,
  marketObservedAt?: string,
): value is string[] {
  if (!Array.isArray(value) || value.length !== V8_LIVE_CAUSAL_AUDIT_COUNT ||
      !value.every(validTimestamp)) {
    return false;
  }
  return marketObservedAt === undefined || value.includes(marketObservedAt);
}

/**
 * Read compatibility for snapshots written by the earlier route. That route
 * appended the receipt to an audit which already started with the same receipt,
 * producing market + ten observations + market. Accept only that exact stored
 * shape; new live inputs still require the canonical eleven-entry audit.
 */
export function validV8StoredCausalObservationTimes(
  value: unknown,
  marketObservedAt?: string,
): value is string[] {
  if (validV8CausalObservationTimes(value, marketObservedAt)) return true;
  return marketObservedAt !== undefined && Array.isArray(value) &&
    value.length === V8_LIVE_CAUSAL_AUDIT_COUNT + 1 &&
    value.every(validTimestamp) && value[0] === marketObservedAt &&
    value[value.length - 1] === marketObservedAt;
}

function validV8LiveFeatureBinding(input: V8LiveInput): boolean {
  const features = input.features;
  if (features.slice(0, 10).some((value) => value < 0) ||
      Math.abs(features[0]! - input.homeXg) > FEATURE_BINDING_EPSILON ||
      Math.abs(features[5]! - input.awayXg) > FEATURE_BINDING_EPSILON) {
    return false;
  }
  // The extractor logs the retained market probabilities, not a second
  // recomputation from decimal odds. Provenance validation already binds those
  // probabilities to the odds within its explicit six-decimal tolerance.
  return input.market.probabilities.every((probability, index) =>
    Math.abs(features[index + 10]! - Math.log(Math.max(probability, 1e-12))) <=
      FEATURE_BINDING_EPSILON
  );
}

/** Runtime guard for the live input accepted by the application adapter. */
export function validV8LiveInput(value: unknown): value is V8LiveInput {
  if (!value || typeof value !== "object") return false;
  const input = value as Partial<V8LiveInput>;
  if (!finite(input.homeXg) || input.homeXg < 0 ||
      !finite(input.awayXg) || input.awayXg < 0 ||
      !Array.isArray(input.features) || input.features.length !== 13 ||
      !input.features.every(finite) || !validV8MarketProvenance(input.market)) {
    return false;
  }
  return validV8CausalObservationTimes(input.causalObservedAt, input.market.observedAt) &&
    validV8LiveFeatureBinding(input as V8LiveInput);
}

