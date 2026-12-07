/**
 * Authorized Python scraper bridge skeletons for the user-approved
 * `soccerdata` and `qiuxiaoce` tools. This module does not launch subprocesses
 * or make network requests itself: production callers inject an approved
 * runner/sidecar, which must respect provider authentication, rate limits, and
 * access controls. Without a runner, configured fields fail as
 * environment-unreachable rather than being filled with synthetic values.
 */

import {
  CANONICAL_METRIC_KEYS,
  SOURCE_FAILURE_REASONS,
  type CanonicalFixtureIdentity,
  type CanonicalMetricKey,
  type SourceFailureReason,
} from "./oracleContract";
import {
  MAX_SOURCE_TIMEOUT_MS,
  type MockSourceAdapter,
  type MockSourceAdapterResponse,
  type SourceSpeedTier,
} from "./oracleOrchestrator";

export type PythonScraperToolName = "soccerdata" | "qiuxiaoce";

export interface PythonScraperExecutionRequest {
  fixture: CanonicalFixtureIdentity;
  fields: readonly CanonicalMetricKey[];
  signal: AbortSignal;
}

/**
 * The injected Python process/sidecar returns canonical observations only.
 * Provenance dates/basis must come from that runner; this bridge adds the
 * unambiguous source name and required fetch_method tag.
 */
export type PythonScraperRunner = (
  request: PythonScraperExecutionRequest,
) => Promise<MockSourceAdapterResponse>;

export interface PythonScraperAdapterOptions {
  /** Capabilities must be explicitly configured; unknown tool coverage is not assumed. */
  supports: readonly CanonicalMetricKey[];
  /** Authorized Python process or sidecar. Omit only while the runner is unavailable. */
  runner?: PythonScraperRunner;
  /** False means the caller has no required credential; the scheduler will skip it. */
  credentials_available?: boolean;
  speed_tier?: SourceSpeedTier;
  reliability?: number;
  timeout_ms?: number;
}

export interface PythonScraperAdaptersOptions {
  soccerdata?: PythonScraperAdapterOptions;
  qiuxiaoce?: PythonScraperAdapterOptions;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSourceFailureReason(value: unknown): value is SourceFailureReason {
  return (SOURCE_FAILURE_REASONS as readonly unknown[]).includes(value);
}

function tagPythonProvenance(sourceName: PythonScraperToolName, candidate: unknown): unknown | null {
  if (!isRecord(candidate) || !isRecord(candidate.provenance)) return null;
  return {
    ...candidate,
    provenance: {
      ...candidate.provenance,
      source_name: sourceName,
      fetch_method: "python_scraper",
    },
  };
}

export function createPythonScraperAdapter(
  sourceName: PythonScraperToolName,
  options: PythonScraperAdapterOptions,
): MockSourceAdapter {
  const supports = [...new Set(options.supports)].filter((metric) =>
    (CANONICAL_METRIC_KEYS as readonly string[]).includes(metric),
  );
  const timeoutMs = Math.min(options.timeout_ms ?? MAX_SOURCE_TIMEOUT_MS, MAX_SOURCE_TIMEOUT_MS);

  return {
    source_name: sourceName,
    supports,
    speed_tier: options.speed_tier ?? "slow",
    reliability: options.reliability ?? (sourceName === "soccerdata" ? 0.68 : 0.64),
    credentials_available: options.credentials_available ?? true,
    timeout_ms: timeoutMs,
    fetch: async ({ fixture, fields }, { signal }): Promise<MockSourceAdapterResponse> => {
      if (!options.runner) return { kind: "failure", reason: "environment-unreachable" };
      if (signal.aborted) return { kind: "failure", reason: "timeout" };

      try {
        const result = await options.runner({ fixture, fields, signal });
        if (!isRecord(result)) return { kind: "failure", reason: "environment-unreachable" };
        if (result.kind === "failure") {
          const reason = isSourceFailureReason(result.reason)
            ? result.reason
            : "environment-unreachable";
          return { kind: "failure", reason };
        }
        if (result.kind !== "observations" || !Array.isArray(result.observations)) {
          return { kind: "failure", reason: "environment-unreachable" };
        }

        const fieldFailures: Partial<Record<CanonicalMetricKey, SourceFailureReason>> = {};
        if (isRecord(result.field_failures)) {
          for (const [metric, reason] of Object.entries(result.field_failures)) {
            if ((CANONICAL_METRIC_KEYS as readonly string[]).includes(metric) &&
              isSourceFailureReason(reason)) {
              fieldFailures[metric as CanonicalMetricKey] = reason;
            }
          }
        }

        return {
          kind: "observations",
          observations: result.observations.flatMap((candidate) => {
            const tagged = tagPythonProvenance(sourceName, candidate);
            return tagged === null ? [] : [tagged];
          }),
          ...(Object.keys(fieldFailures).length > 0 ? { field_failures: fieldFailures } : {}),
        };
      } catch {
        return {
          kind: "failure",
          reason: signal.aborted ? "timeout" : "environment-unreachable",
        };
      }
    },
  };
}

export function createSoccerdataAdapter(options: PythonScraperAdapterOptions): MockSourceAdapter {
  return createPythonScraperAdapter("soccerdata", options);
}

export function createQiuxiaoceAdapter(options: PythonScraperAdapterOptions): MockSourceAdapter {
  return createPythonScraperAdapter("qiuxiaoce", options);
}

/**
 * Return both named skeletons. Unconfigured tools advertise no capabilities,
 * so they cannot create false eligible-source failures or fabricated evidence.
 */
export function createPythonBypassAdapters(
  options: PythonScraperAdaptersOptions = {},
): MockSourceAdapter[] {
  return [
    createSoccerdataAdapter(options.soccerdata ?? { supports: [] }),
    createQiuxiaoceAdapter(options.qiuxiaoce ?? { supports: [] }),
  ];
}
