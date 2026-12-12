// Shared HTTP adapter factory for canonical stats providers.
//
// The factory is deliberately fail-soft: transport, parsing, and normalisation
// failures return null, and only values explicitly produced by a provider
// normaliser reach the aggregator. Raw response logging is bounded and never
// includes request URLs or credentials.

import type { SourceContext, SourceHandler } from "./context";
import type { MatchStatsQuery, SourcePayload, StatField, StatSourceName } from "../types";

export type HttpSourceUrl = (match: MatchStatsQuery, ctx: SourceContext) => string | null;
export type HttpSourceLoad = (match: MatchStatsQuery, ctx: SourceContext) => Promise<unknown | null>;
export type HttpSourceNormalizer = (
  raw: unknown,
  match: MatchStatsQuery,
  ctx: SourceContext,
) => SourcePayload | null;

export interface HttpSourceAdapterConfig {
  name: StatSourceName;
  capabilities: readonly StatField[];
  available: SourceHandler["available"];
  /** A single JSON/text endpoint, used when `load` is not supplied. */
  url?: HttpSourceUrl;
  /** Custom bounded multi-request loader for providers with fixture resolution. */
  load?: HttpSourceLoad;
  headers?: (match: MatchStatsQuery, ctx: SourceContext) => Record<string, string>;
  text?: boolean;
  normalize: HttpSourceNormalizer;
}

const RAW_LOG_LIMIT = 2_048;

function boundedRawForLog(raw: unknown): string {
  let serialized: string;
  try {
    const json = JSON.stringify(raw);
    serialized = json === undefined ? String(raw) : json;
  } catch {
    serialized = String(raw);
  }
  return serialized.length > RAW_LOG_LIMIT
    ? `${serialized.slice(0, RAW_LOG_LIMIT)}… [truncated]`
    : serialized;
}

/** Build a SourceHandler around the repository's shared, timeout-bounded HTTP boundary. */
export function createHttpSourceAdapter(config: HttpSourceAdapterConfig): SourceHandler {
  return {
    name: config.name,
    capabilities: [...config.capabilities],
    available: config.available,

    async fetch(match, ctx): Promise<SourcePayload | null> {
      try {
        let raw: unknown | null;
        if (config.load) {
          raw = await config.load(match, ctx);
        } else {
          const url = config.url?.(match, ctx);
          if (!url) return null;
          const result = await ctx.http(url, {
            timeoutMs: ctx.timeoutMs,
            text: config.text,
            headers: config.headers?.(match, ctx),
          });
          if (result.status !== "ok") return null;
          raw = result.data;
        }

        if (raw === null || raw === undefined) return null;
        ctx.log(`[${config.name}] raw: ${boundedRawForLog(raw)}`);
        return config.normalize(raw, match, ctx);
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        ctx.log(`[${config.name}] adapter failed closed: ${detail}`);
        return null;
      }
    },
  };
}
