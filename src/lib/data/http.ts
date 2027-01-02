import { isDiagnosticReadOnly, recordDiagnosticBackgroundObservation } from "../diagnosticReadOnly";

// ĞIGI GIVØ — Fail-soft HTTP layer for the stats data sources.
//
// Every external call made by the stats aggregator goes through here. The
// contract is simple and absolute:
//   · never throws — a failed source returns null (the aggregator falls
//     through to the next source);
//   · every request has a hard deadline (AbortController), so a hung source
//     cannot stall match processing;
//   · 429 / 5xx are reported distinctly so the aggregator can arm a cooldown.

export type HttpResult =
  | { status: "ok"; data: unknown; httpStatus: number }
  | { status: "timeout"; httpStatus: number | null }
  | { status: "rate-limited"; httpStatus: number; body?: string }
  | { status: "not-found"; httpStatus: number; body?: string }
  | { status: "server-error"; httpStatus: number; body?: string }
  | { status: "http-error"; httpStatus: number; body?: string }
  | { status: "network-error"; httpStatus: number | null }
  | { status: "invalid-json"; httpStatus: number | null }
  | { status: "empty"; httpStatus: number | null };

export interface HttpRequestOptions {
  headers?: Record<string, string>;
  method?: string;
  body?: BodyInit | null;
  timeoutMs?: number;
  /** Return the raw text instead of parsed JSON. */
  text?: boolean;
  /** Optional per-call user agent override. */
  userAgent?: string;
  /** Allow an orchestrator's source-level timeout to abort the underlying request. */
  signal?: AbortSignal;
}

const DEFAULT_USER_AGENT = "Mozilla/5.0 (compatible; GigiGivo/1.0)";
const DEFAULT_TIMEOUT_MS = 12_000;

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

/**
 * Fetch JSON or text with a hard deadline, returning a typed outcome.
 *
 * AbortController is necessary for cancellation, but it is not sufficient on
 * every Next.js/Node/Termux fetch implementation: a mock or an undici body
 * read can remain pending after abort. The deadline promise is therefore
 * raced against the complete fetch + body-consumption operation. The operation
 * remains attached to the race so a late rejection is handled rather than
 * becoming an unhandled rejection.
 */
export async function fetchWithTimeout(
  url: string,
  opts: HttpRequestOptions = {},
): Promise<HttpResult> {
  const requestedTimeout = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timeoutMs = Number.isFinite(requestedTimeout)
    ? Math.max(0, requestedTimeout)
    : DEFAULT_TIMEOUT_MS;
  const controller = new AbortController();
  if (opts.signal?.aborted) return { status: "timeout", httpStatus: null };

  let timedOut = false;
  let callerAborted = false;
  let responseHttpStatus: number | null = null;
  let rejectDeadline: (reason?: unknown) => void = () => undefined;
  let operation!: Promise<HttpResult>;
  let diagnosticPendingRecorded = false;
  const recordDiagnosticPending = (reason: "caller-abort" | "timeout"): void => {
    // A fetch implementation can ignore AbortSignal and leave its operation
    // pending after this function returns. Track the complete fetch + body
    // operation so a later settlement clears only the pending status, not the
    // timeout evidence itself.
    if (!isDiagnosticReadOnly() || diagnosticPendingRecorded) return;
    diagnosticPendingRecorded = true;
    const data = {
      label: "http",
      reason,
      timeoutMs,
    };
    recordDiagnosticBackgroundObservation(data, operation);
  };
  const deadline = new Promise<never>((_resolve, reject) => {
    rejectDeadline = reject;
  });
  const abortFromCaller = () => {
    callerAborted = true;
    recordDiagnosticPending("caller-abort");
    controller.abort(opts.signal?.reason);
    rejectDeadline(new Error("Request cancelled by caller"));
  };
  operation = Promise.resolve().then(async (): Promise<HttpResult> => {
    const res = await fetch(url, {
      ...(opts.method ? { method: opts.method } : {}),
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      headers: {
        "User-Agent": opts.userAgent ?? DEFAULT_USER_AGENT,
        Accept: opts.text ? "text/html,application/xhtml+xml,text/plain,*/*" : "application/json",
        ...(opts.headers ?? {}),
      },
      signal: controller.signal,
      cache: "no-store",
    });
    responseHttpStatus = res.status;

    if (!res.ok) {
      let body: string | undefined;
      try {
        body = (await res.text()).slice(0, 1_000) || undefined;
      } catch (error) {
        // A cancellation while reading an error body is still a timeout, not
        // a reason to discard the fact that an HTTP response was received.
        if (controller.signal.aborted || isAbortError(error)) throw error;
      }
      const result = {
        httpStatus: res.status,
        ...(body ? { body } : {}),
      };
      if (res.status === 429) return { status: "rate-limited" as const, ...result };
      if (res.status === 404) return { status: "not-found" as const, ...result };
      if (res.status >= 500) return { status: "server-error" as const, ...result };
      return { status: "http-error" as const, ...result };
    }

    let body: unknown;
    try {
      body = opts.text ? await res.text() : await res.json();
    } catch (error) {
      if (controller.signal.aborted || isAbortError(error)) throw error;
      if (!opts.text) return { status: "invalid-json" as const, httpStatus: res.status };
      throw error;
    }
    if (body === null || body === undefined || (typeof body === "string" && body.length === 0)) {
      return { status: "empty" as const, httpStatus: res.status };
    }
    return { status: "ok" as const, data: body, httpStatus: res.status };
  });

  opts.signal?.addEventListener("abort", abortFromCaller, { once: true });
  if (opts.signal?.aborted) abortFromCaller();

  const timer = setTimeout(() => {
    timedOut = true;
    recordDiagnosticPending("timeout");
    controller.abort();
    rejectDeadline(new Error(`Request exceeded ${timeoutMs}ms`));
  }, timeoutMs);

  try {
    return await Promise.race([operation, deadline]);
  } catch (error) {
    if (
      timedOut || callerAborted || controller.signal.aborted || isAbortError(error) ||
      (error instanceof Error && error.name === "TimeoutError")
    ) {
      return { status: "timeout", httpStatus: responseHttpStatus };
    }
    return { status: "network-error", httpStatus: responseHttpStatus };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", abortFromCaller);
  }
}

/**
 * Convenience wrapper that reduces a typed outcome to parsed JSON or null.
 * Preferred by sources that do not need to distinguish timeout vs 404.
 */
export async function fetchJson<T>(
  url: string,
  opts: HttpRequestOptions = {},
): Promise<T | null> {
  const res = await fetchWithTimeout(url, opts);
  return res.status === "ok" ? (res.data as T) : null;
}
