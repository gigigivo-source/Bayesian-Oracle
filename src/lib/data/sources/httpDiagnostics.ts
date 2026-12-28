import type { HttpResult } from "../http";
import type { SourceContext } from "./context";

/**
 * Record a failed provider request without collapsing an HTTP answer into a
 * transport error. The detail is deliberately bounded and contains no request
 * headers or API key; callers still own the provider-specific log format.
 */
export function reportSourceHttpFailure(
  ctx: SourceContext,
  source: string,
  stage: string,
  result: HttpResult,
): void {
  if (result.status === "ok") return;
  const body = "body" in result && result.body ? ` — ${result.body.slice(0, 500)}` : "";
  const status = `${result.status}${typeof result.httpStatus === "number" ? ` HTTP ${result.httpStatus}` : ""}`;
  const detail = `${source} ${stage} failed: ${status}${body}`;

  if (result.status === "timeout") {
    ctx.reportFailure?.("timeout", detail);
  } else if (result.status === "not-found" || result.status === "empty") {
    ctx.reportFailure?.("provider-no-data", detail);
  } else if (result.status === "rate-limited") {
    ctx.reportRateLimit?.(`${source} HTTP ${result.httpStatus}`);
    ctx.reportFailure?.("environment-unreachable", detail);
  } else if (result.status === "http-error" && (result.httpStatus === 401 || result.httpStatus === 402)) {
    ctx.reportFailure?.("provider-access-denied", detail);
  } else {
    ctx.reportFailure?.("environment-unreachable", detail);
  }
  ctx.log(`[${source}] ${detail}`);
}
