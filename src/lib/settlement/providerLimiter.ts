export interface ProviderRunOptions {
  /** Do not start or wait beyond this epoch-millisecond deadline. */
  deadline?: number;
}

export interface ProviderLimiterOptions {
  /** Minimum spacing between completed provider operations. */
  minIntervalMs?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** Maximum random jitter added to exponential backoff. */
  maxJitterMs?: number;
}

interface FailureState {
  count: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function headerValue(error: unknown, name: string): string | null {
  const root = asRecord(error);
  const response = asRecord(root?.response);
  const headers = asRecord(response?.headers);
  if (!headers) return null;
  const get = headers.get;
  if (typeof get === "function") {
    const value = (get as (key: string) => unknown).call(headers, name);
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }
  const value = headers[name] ?? headers[name.toLowerCase()];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

/** Parse Retry-After seconds or an HTTP date without throwing on bad input. */
function retryAfterMs(error: unknown): number | null {
  const root = asRecord(error);
  const explicitMs = root?.retryAfterMs;
  if (typeof explicitMs === "number" && Number.isFinite(explicitMs) && explicitMs >= 0) {
    return explicitMs;
  }
  const explicitSeconds = root?.retryAfter;
  if (typeof explicitSeconds === "number" && Number.isFinite(explicitSeconds) && explicitSeconds >= 0) {
    return explicitSeconds * 1000;
  }
  const raw = headerValue(error, "retry-after");
  if (!raw) return null;
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Number(raw) * 1000;
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
}

/**
 * Serialize operations per provider and leave a cooldown after each one.
 * The promise tail also coalesces concurrent callers instead of allowing a
 * burst of scoreboard requests when several routes arrive together.
 */
export class ProviderRateLimiter {
  private readonly minIntervalMs: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly maxJitterMs: number;
  private readonly tails = new Map<string, Promise<void>>();
  private readonly nextAt = new Map<string, number>();
  private readonly failures = new Map<string, FailureState>();

  constructor(options: ProviderLimiterOptions = {}) {
    this.minIntervalMs = Math.max(0, options.minIntervalMs ?? 1_000);
    this.baseBackoffMs = Math.max(1, options.baseBackoffMs ?? 1_000);
    this.maxBackoffMs = Math.max(this.baseBackoffMs, options.maxBackoffMs ?? 60_000);
    this.maxJitterMs = Math.max(0, options.maxJitterMs ?? 100);
  }

  private async waitForSlot(provider: string, deadline?: number): Promise<void> {
    const delay = Math.max(0, (this.nextAt.get(provider) ?? 0) - Date.now());
    if (deadline !== undefined && (Date.now() >= deadline || Date.now() + delay > deadline)) {
      throw new Error(`provider ${provider} cooldown exceeds the settlement deadline`);
    }
    if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
    if (deadline !== undefined && Date.now() >= deadline) {
      throw new Error(`provider ${provider} cooldown exhausted the settlement deadline`);
    }
  }

  recordSuccess(provider: string): void {
    this.failures.delete(provider);
    this.nextAt.set(provider, Date.now() + this.minIntervalMs);
  }

  /** Record a failed/unavailable probe and return the applied backoff. */
  recordFailure(provider: string, error: unknown): number {
    const previous = this.failures.get(provider)?.count ?? 0;
    const count = previous + 1;
    this.failures.set(provider, { count });
    const retryAfter = retryAfterMs(error);
    const exponential = Math.min(
      this.maxBackoffMs,
      this.baseBackoffMs * (2 ** Math.min(count - 1, 16)),
    );
    // Retry-After is a hint, not permission to hold a bounded worker for
    // hours. Preserve shorter server cooldowns, but cap long ones at the
    // configured maximum so the next tick can make progress.
    const backoff = Math.min(retryAfter ?? exponential, this.maxBackoffMs);
    const jitter = retryAfter === null && this.maxJitterMs > 0
      ? Math.floor(Math.random() * (this.maxJitterMs + 1))
      : 0;
    const applied = Math.max(0, backoff + jitter);
    this.nextAt.set(provider, Date.now() + Math.max(this.minIntervalMs, applied));
    return applied;
  }

  async run<T>(provider: string, operation: () => Promise<T>, options: ProviderRunOptions = {}): Promise<T> {
    const previous = this.tails.get(provider) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.catch(() => undefined).then(() => gate);
    this.tails.set(provider, tail);
    await previous.catch(() => undefined);

    try {
      await this.waitForSlot(provider, options.deadline);
      const result = await operation();
      this.recordSuccess(provider);
      return result;
    } catch (error) {
      this.recordFailure(provider, error);
      throw error;
    } finally {
      release();
    }
  }

  /** Test/operator hook; does not cancel work already in flight. */
  reset(provider?: string): void {
    if (provider === undefined) {
      this.nextAt.clear();
      this.failures.clear();
      return;
    }
    this.nextAt.delete(provider);
    this.failures.delete(provider);
  }
}
