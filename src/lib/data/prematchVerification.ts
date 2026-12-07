import type { StatsFieldSources } from "./aggregator";
import type { CanonicalMatchStats, StatKey } from "./types";

export const ADVANCED_PROOF_FIELDS = ["xg", "shots", "shotsOnTarget", "corners"] as const satisfies readonly StatKey[];
export type AdvancedProofField = (typeof ADVANCED_PROOF_FIELDS)[number];

export interface AdvancedStatCandidate {
  field: AdvancedProofField;
  home: { value: number | null; source: string | null };
  away: { value: number | null; source: string | null };
}

export interface AdvancedStatProof {
  passed: boolean;
  policy: string;
  field: AdvancedProofField | null;
  home: { value: number; source: string } | null;
  away: { value: number; source: string } | null;
  candidates: AdvancedStatCandidate[];
}

const ADVANCED_PROOF_POLICY =
  "At least one listed field must have finite non-negative values and exact source attribution for both home and away.";

function proofSource(value: string | undefined): string | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const source = value.trim();
  return /^(?:unknown|unavailable|mixed|n\/?a|null)$/i.test(source) ? null : source;
}

/** Build a strict proof from canonical values and the aggregator's per-side map. */
export function buildAdvancedStatProof(
  stats: CanonicalMatchStats | null,
  fieldSources: StatsFieldSources,
): AdvancedStatProof {
  const candidates: AdvancedStatCandidate[] = ADVANCED_PROOF_FIELDS.map((field) => {
    const homeValue = stats?.home[field] ?? null;
    const awayValue = stats?.away[field] ?? null;
    const validValue = (value: number | null): number | null =>
      typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
    return {
      field,
      home: {
        value: validValue(homeValue),
        source: proofSource(fieldSources.home[field]),
      },
      away: {
        value: validValue(awayValue),
        source: proofSource(fieldSources.away[field]),
      },
    };
  });
  const qualifying = candidates.find((candidate) =>
    candidate.home.value !== null && candidate.away.value !== null &&
    candidate.home.source !== null && candidate.away.source !== null,
  );

  return {
    passed: qualifying !== undefined,
    policy: ADVANCED_PROOF_POLICY,
    field: qualifying?.field ?? null,
    home: qualifying
      ? { value: qualifying.home.value!, source: qualifying.home.source! }
      : null,
    away: qualifying
      ? { value: qualifying.away.value!, source: qualifying.away.source! }
      : null,
    candidates,
  };
}

const SENSITIVE_QUERY_KEY = /(?:api[-_]?key|key|token|secret|auth|signature|credential|password)/i;

function escapeRegExp(value: string): string {
  const special = new Set([
    ".", "*", "+", "?", "^", "$", "{", "}", "(", ")", "|", "[", "]",
    String.fromCharCode(92),
  ]);
  return Array.from(value, (character) =>
    special.has(character) ? String.fromCharCode(92) + character : character,
  ).join("");
}

/** Remove query/path credentials before trace URLs are included in proof output. */
export function redactProofUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    if (url.username) url.username = "REDACTED";
    if (url.password) url.password = "REDACTED";
    for (const key of [...url.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY.test(key)) url.searchParams.set(key, "REDACTED");
    }
    url.pathname = url.pathname
      .replace(/(\/api\/v\d+\/json\/)[^/]+(?=\/|$)/i, "$1REDACTED")
      .replace(/\/(api[-_]?key|token|access[-_]?token|secret|signature|credential|password)\/[^/]+/gi, "/$1/REDACTED");
    return url.toString();
  } catch {
    return "[invalid URL]";
  }
}

/** Scrub credentials echoed in provider error details before emitting a proof. */
export function redactProofText(text: string, secretValues: readonly string[] = []): string {
  let safe = text
    .replace(/\bBearer\s+[^&\s,;)'\"]+/gi, "Bearer REDACTED")
    .replace(/((?:["']?authorization["']?)\s*[:=]\s*)[^&\r\n,;]+/gi, "$1REDACTED")
    .replace(/(["']?\b(?:[\w-]*api[-_ ]?key|[\w-]+[-_]key|key|[\w-]*token|[\w-]*secret|password|credential|cookie|set-cookie)["']?\s*[:=]\s*["']?)[^&\s,;\"'}]+/gi, "$1REDACTED")
    .replace(/(https?:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi, "$1REDACTED@");
  safe = safe.replace(/(\/api\/v\d+\/json\/)[^/\s]+/gi, "$1REDACTED");

  for (const value of secretValues) {
    const secret = value.trim();
    if (secret.length < 3) continue;
    const variants = [secret];
    try {
      variants.push(encodeURIComponent(secret));
    } catch {
      // Ignore invalid Unicode in a configured value; the literal is still scrubbed.
    }
    for (const variant of variants) {
      const pattern = new RegExp(escapeRegExp(variant), "gi");
      safe = safe.replace(pattern, "REDACTED");
    }
  }
  return safe.slice(0, 500);
}
