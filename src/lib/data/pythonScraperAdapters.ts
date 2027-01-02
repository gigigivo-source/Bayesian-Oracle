import { spawn, type SpawnOptions } from "node:child_process";
import { isDiagnosticReadOnly, recordDiagnosticObservation } from "../diagnosticReadOnly";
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

export interface PythonScraperFixtureContext {
  leagueSlug: string;
  eventId: string;
  homeTeam: string;
  awayTeam: string;
  date: string;
  state?: "pre" | "in" | "post" | null;
}

export interface PythonScraperExecutionRequest {
  fixture: CanonicalFixtureIdentity;
  fields: readonly CanonicalMetricKey[];
  fixture_context?: PythonScraperFixtureContext;
  signal: AbortSignal;
}

/** The subprocess/sidecar returns strict canonical observations and source metadata. */
export type PythonScraperRunner = (
  request: PythonScraperExecutionRequest,
) => Promise<MockSourceAdapterResponse>;

export interface PythonScraperAdapterOptions {
  /** Capabilities must be explicitly configured; unknown tool coverage is not assumed. */
  supports: readonly CanonicalMetricKey[];
  /** Authorized Python process or sidecar. Omit only while the runner is unavailable. */
  runner?: PythonScraperRunner;
  /** Query values are sent to the configured public data endpoint, never inferred from canonical IDs. */
  fixture_context?: PythonScraperFixtureContext;
  /** False means the caller has no required credential; the scheduler will skip it. */
  credentials_available?: boolean;
  speed_tier?: SourceSpeedTier;
  reliability?: number;
  timeout_ms?: number;
  fallback_only?: boolean;
  /** Restrict a deferred bypass to fields whose primary provider reported this HTTP status. */
  fallback_on_http_status?: number;
}

export interface PythonScraperAdaptersOptions {
  soccerdata?: PythonScraperAdapterOptions;
  qiuxiaoce?: PythonScraperAdapterOptions;
}

export interface PythonSubprocessRunnerOptions {
  endpoint: string;
  token?: string;
  timeout_ms?: number;
  max_stdout_bytes?: number;
}

const MAX_STDOUT_BYTES = 1_000_000;
const MAX_STDERR_BYTES = 8_000;
const DEFAULT_PROCESS_TIMEOUT_MS = MAX_SOURCE_TIMEOUT_MS;
const PYTHON_METRICS = [
  "team_xG",
  "team_xGA",
  "goals_scored",
  "goals_conceded",
  "corner_average_per_game",
  "raw_corner_count",
] as const satisfies readonly CanonicalMetricKey[];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isSourceFailureReason(value: unknown): value is SourceFailureReason {
  return (SOURCE_FAILURE_REASONS as readonly unknown[]).includes(value);
}

function validHttpStatus(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599;
}

function taggedObservations(
  sourceName: PythonScraperToolName,
  candidates: readonly unknown[],
): unknown[] {
  return candidates.flatMap((candidate) => {
    if (!isRecord(candidate) || !isRecord(candidate.provenance)) return [];
    const provenance = candidate.provenance;
    return [{
      ...candidate,
      provenance: {
        ...provenance,
        source_name: sourceName,
        fetch_method: "python_scraper",
      },
    }];
  });
}

function safeProcessEnv(
  sourceName: PythonScraperToolName,
  options: PythonSubprocessRunnerOptions,
): NodeJS.ProcessEnv {
  const endpointName = sourceName === "soccerdata" ? "SOCCERDATA_BYPASS_URL" : "QIUXIAOCE_BYPASS_URL";
  const tokenName = sourceName === "soccerdata" ? "SOCCERDATA_BYPASS_TOKEN" : "QIUXIAOCE_BYPASS_TOKEN";
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    LANG: process.env.LANG ?? "C.UTF-8",
    NODE_ENV: process.env.NODE_ENV ?? "production",
    PYTHONDONTWRITEBYTECODE: "1",
    TZ: process.env.TZ ?? "UTC",
    [endpointName]: options.endpoint,
  };
  for (const key of ["SSL_CERT_FILE", "SSL_CERT_DIR"] as const) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (options.token) env[tokenName] = options.token;
  return env;
}

/**
 * Launch the repository's fixed Python script without a shell. Inputs travel
 * over stdin and only a bounded JSON response is accepted on stdout.
 */
export function createPythonSubprocessRunner(
  sourceName: PythonScraperToolName,
  options: PythonSubprocessRunnerOptions,
): PythonScraperRunner {
  return (request) => {
    if (isDiagnosticReadOnly()) {
      recordDiagnosticObservation("diagnostic.subprocess_blocked", { source: sourceName });
      return Promise.resolve<MockSourceAdapterResponse>({
        kind: "failure",
        reason: "environment-unreachable",
      });
    }
    return new Promise<MockSourceAdapterResponse>((resolveResponse) => {
    const timeoutMs = Math.min(
      Math.max(1, options.timeout_ms ?? DEFAULT_PROCESS_TIMEOUT_MS),
      MAX_SOURCE_TIMEOUT_MS,
    );
    const maxStdoutBytes = Math.min(
      Math.max(1, options.max_stdout_bytes ?? MAX_STDOUT_BYTES),
      MAX_STDOUT_BYTES,
    );

    let child: ReturnType<typeof spawn>;
    try {
      const spawnOptions: SpawnOptions = {
        env: safeProcessEnv(sourceName, options),
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      };
      child = sourceName === "soccerdata"
        ? spawn("python3", ["scripts/bypass_soccerdata.py"], spawnOptions)
        : spawn("python3", ["scripts/bypass_qiuxiaoce.py"], spawnOptions);
    } catch {
      resolveResponse({ kind: "failure", reason: "environment-unreachable" });
      return;
    }
    const stdinStream = child.stdin;
    const stdoutStream = child.stdout;
    const stderrStream = child.stderr;
    if (!stdinStream || !stdoutStream || !stderrStream) {
      child.kill();
      resolveResponse({ kind: "failure", reason: "environment-unreachable" });
      return;
    }

    let stdout = "";
    let stderr = "";
    let settled = false;
    let timedOut = false;
    let oversized = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | undefined;
    const finish = (response: MockSourceAdapterResponse) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutHandle);
      if (forceKillTimer !== undefined) clearTimeout(forceKillTimer);
      request.signal.removeEventListener("abort", abortChild);
      resolveResponse(response);
    };
    const killChild = () => {
      if (child.exitCode !== null || child.killed) return;
      child.kill("SIGTERM");
      forceKillTimer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
      }, 100);
    };
    const abortChild = () => {
      timedOut = true;
      killChild();
    };
    const timeoutHandle = setTimeout(() => {
      timedOut = true;
      killChild();
    }, timeoutMs);

    if (request.signal.aborted) {
      abortChild();
      return;
    }
    request.signal.addEventListener("abort", abortChild, { once: true });

    stdoutStream.on("data", (chunk: Buffer | string) => {
      stdout += chunk.toString();
      if (Buffer.byteLength(stdout, "utf8") > maxStdoutBytes) {
        oversized = true;
        killChild();
      }
    });
    stderrStream.on("data", (chunk: Buffer | string) => {
      if (Buffer.byteLength(stderr, "utf8") < MAX_STDERR_BYTES) {
        stderr = (stderr + chunk.toString()).slice(0, MAX_STDERR_BYTES);
      }
    });
    child.on("error", () => finish({ kind: "failure", reason: "environment-unreachable" }));
    child.on("close", (code) => {
      if (timedOut || request.signal.aborted) {
        finish({ kind: "failure", reason: "timeout" });
        return;
      }
      if (oversized) {
        finish({ kind: "failure", reason: "environment-unreachable" });
        return;
      }
      if (code !== 0) {
        finish({ kind: "failure", reason: "environment-unreachable" });
        return;
      }
      try {
        const parsed: unknown = JSON.parse(stdout.trim());
        if (!isRecord(parsed)) throw new Error("not-json-object");
        if (parsed.kind === "failure") {
          const reason = isSourceFailureReason(parsed.reason)
            ? parsed.reason
            : "environment-unreachable";
          finish({
            kind: "failure",
            reason,
            ...(validHttpStatus(parsed.http_status) ? { http_status: parsed.http_status } : {}),
          });
          return;
        }
        if (parsed.kind !== "observations" || !Array.isArray(parsed.observations)) {
          throw new Error("invalid-python-response");
        }
        const observations = parsed.observations;
        const fieldFailures: Partial<Record<CanonicalMetricKey, SourceFailureReason>> = {};
        if (isRecord(parsed.field_failures)) {
          for (const [metric, reason] of Object.entries(parsed.field_failures)) {
            if ((CANONICAL_METRIC_KEYS as readonly string[]).includes(metric) && isSourceFailureReason(reason)) {
              fieldFailures[metric as CanonicalMetricKey] = reason;
            }
          }
        }
        finish({
          kind: "observations",
          observations,
          ...(Object.keys(fieldFailures).length > 0 ? { field_failures: fieldFailures } : {}),
          ...(validHttpStatus(parsed.http_status) ? { http_status: parsed.http_status } : {}),
        });
      } catch {
        // Stderr is intentionally not returned; it can contain provider URLs or other private details.
        void stderr;
        finish({ kind: "failure", reason: "environment-unreachable" });
      }
    });

    const fixtureContext = request.fixture_context;
    const input = JSON.stringify({
      fixture: request.fixture,
      fields: request.fields,
      ...(fixtureContext ? { fixture_context: fixtureContext } : {}),
    });
    stdinStream.on("error", () => {
      // The close handler below reports a structured failure; EPIPE is expected if a script exits early.
    });
    stdinStream.end(input);
    });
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
    fetch_method: "python_scraper",
    ...(options.fallback_only ? { fallback_only: true } : {}),
    ...(options.fallback_on_http_status !== undefined
      ? { fallback_on_http_status: options.fallback_on_http_status }
      : {}),
    fetch: async ({ fixture, fields }, { signal }): Promise<MockSourceAdapterResponse> => {
      if (isDiagnosticReadOnly()) {
        recordDiagnosticObservation("diagnostic.subprocess_blocked", { source: sourceName });
        return { kind: "failure", reason: "environment-unreachable" };
      }
      if (!options.runner) return { kind: "failure", reason: "environment-unreachable" };
      if (signal.aborted) return { kind: "failure", reason: "timeout" };

      try {
        const result = await options.runner({
          fixture,
          fields,
          ...(options.fixture_context ? { fixture_context: options.fixture_context } : {}),
          signal,
        });
        if (!isRecord(result)) return { kind: "failure", reason: "environment-unreachable" };
        if (result.kind === "failure") {
          const reason = isSourceFailureReason(result.reason)
            ? result.reason
            : "environment-unreachable";
          return {
            kind: "failure",
            reason,
            ...(validHttpStatus(result.http_status) ? { http_status: result.http_status } : {}),
          };
        }
        if (result.kind !== "observations" || !Array.isArray(result.observations)) {
          return { kind: "failure", reason: "environment-unreachable" };
        }

        const fieldFailures: Partial<Record<CanonicalMetricKey, SourceFailureReason>> = {};
        if (isRecord(result.field_failures)) {
          for (const [metric, reason] of Object.entries(result.field_failures)) {
            if ((CANONICAL_METRIC_KEYS as readonly string[]).includes(metric) && isSourceFailureReason(reason)) {
              fieldFailures[metric as CanonicalMetricKey] = reason;
            }
          }
        }

        return {
          kind: "observations",
          observations: taggedObservations(sourceName, result.observations),
          ...(Object.keys(fieldFailures).length > 0 ? { field_failures: fieldFailures } : {}),
          ...(validHttpStatus(result.http_status) ? { http_status: result.http_status } : {}),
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
 * Return both named adapters. Unconfigured tools advertise no capabilities,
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

/** Production configuration: a separate authorized public endpoint is required per adapter. */
export function createConfiguredPythonBypassAdapters(
  fixtureContext: PythonScraperFixtureContext,
): MockSourceAdapter[] {
  const configurations = [
    {
      name: "soccerdata" as const,
      endpoint: process.env.SOCCERDATA_BYPASS_URL?.trim(),
      token: process.env.SOCCERDATA_BYPASS_TOKEN?.trim(),
    },
    {
      name: "qiuxiaoce" as const,
      endpoint: process.env.QIUXIAOCE_BYPASS_URL?.trim(),
      token: process.env.QIUXIAOCE_BYPASS_TOKEN?.trim(),
    },
  ];
  return configurations.flatMap(({ name, endpoint, token }) => {
    if (!endpoint) return [];
    const runner = createPythonSubprocessRunner(name, {
      endpoint,
      ...(token ? { token } : {}),
    });
    const options: PythonScraperAdapterOptions = {
      supports: PYTHON_METRICS,
      runner,
      fixture_context: fixtureContext,
      credentials_available: true,
      fallback_only: true,
      fallback_on_http_status: 403,
      timeout_ms: MAX_SOURCE_TIMEOUT_MS,
    };
    return [name === "soccerdata"
      ? createSoccerdataAdapter(options)
      : createQiuxiaoceAdapter(options)];
  });
}
