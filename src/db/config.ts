import type { PoolConfig } from "pg";

const DEFAULT_POOL_MAX = 5;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_STATEMENT_TIMEOUT_MS = 15_000;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1"]);

type Environment = Readonly<Record<string, string | undefined>>;

function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, "")
    .replace(/\.$/, "");
  return LOOPBACK_HOSTS.has(normalized);
}

/**
 * Validate and normalize the runtime/Drizzle connection URL without ever
 * including its credentials in an error message.
 *
 * Local Termux PostgreSQL may use loopback without TLS. Every non-loopback
 * database is upgraded to verified TLS, including Neon URLs that arrive with
 * `sslmode=require` or no SSL query parameter. Explicitly insecure remote modes
 * are rejected rather than silently accepted.
 */
export function normalizeDatabaseUrl(value: string | undefined): string {
  const raw = value?.trim();
  if (!raw) throw new Error("DATABASE_URL is required");

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("DATABASE_URL must be a valid PostgreSQL connection URL");
  }

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error("DATABASE_URL must use the postgres:// or postgresql:// protocol");
  }
  if (!url.hostname) {
    throw new Error("DATABASE_URL must include a database host");
  }

  if (isLoopbackHost(url.hostname)) return raw;

  const sslModes = url.searchParams.getAll("sslmode").map((mode) => mode.toLowerCase());
  const sslOptions = url.searchParams.getAll("ssl").map((option) => option.toLowerCase());
  const explicitlyDisablesTls = sslModes.some((mode) => mode === "disable" || mode === "no-verify") ||
    sslOptions.some((option) =>
      ["false", "0", "no", "off", "disable", "disabled", "no-verify"].includes(option),
    );
  if (explicitlyDisablesTls) {
    throw new Error("Remote DATABASE_URL must not disable TLS or certificate verification");
  }

  // pg-connection-string maps verify-full to certificate-chain and hostname
  // validation. Remove ambiguous compatibility/boolean settings so they cannot
  // weaken this explicit mode. Keep sslrootcert/sslcert/sslkey, which pg loads.
  url.searchParams.delete("ssl");
  url.searchParams.delete("uselibpqcompat");
  url.searchParams.set("sslmode", "verify-full");
  return url.toString();
}

function boundedInteger(
  environment: Environment,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const raw = environment[name];
  if (raw === undefined || raw.trim() === "") return fallback;

  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}`);
  }
  return value;
}

/** Build a validated PostgreSQL pool configuration for the app and tests. */
export function buildDatabasePoolConfig(environment: Environment = process.env): PoolConfig {
  return {
    connectionString: normalizeDatabaseUrl(environment.DATABASE_URL),
    application_name: environment.PGAPPNAME?.trim() || "gigi-givo-oracle",
    connectionTimeoutMillis: boundedInteger(
      environment,
      "PGCONNECT_TIMEOUT_MS",
      DEFAULT_CONNECT_TIMEOUT_MS,
      1_000,
      60_000,
    ),
    statement_timeout: boundedInteger(
      environment,
      "PGSTATEMENT_TIMEOUT_MS",
      DEFAULT_STATEMENT_TIMEOUT_MS,
      1_000,
      120_000,
    ),
    idle_in_transaction_session_timeout: 15_000,
    idleTimeoutMillis: 20_000,
    max: boundedInteger(environment, "PGPOOL_MAX", DEFAULT_POOL_MAX, 1, 20),
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  };
}
