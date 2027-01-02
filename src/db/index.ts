import { drizzle } from "drizzle-orm/node-postgres";
import { Pool, type PoolClient } from "pg";
import { sql } from "drizzle-orm";
import { buildDatabasePoolConfig } from "./config";
import {
  diagnosticDatabaseClient,
  isDiagnosticReadOnly,
  suppressDiagnosticWrite,
} from "../lib/diagnosticReadOnly";

type DbClient = ReturnType<typeof drizzle>;

const globalForDb = globalThis as typeof globalThis & {
  __arenaNextJsPostgresqlPool?: Pool;
};

let cachedDb: DbClient | undefined;

const DIAGNOSTIC_DATABASE_WRITE_METHODS = new Set(["insert", "update", "delete", "transaction", "execute"]);
const DIAGNOSTIC_POOL_WRITE_METHODS = new Set(["query", "connect", "end"]);

function diagnosticQueryText(value: unknown): string {
  if (typeof value === "string") return value;
  if (value && typeof value === "object" && "text" in value) {
    const text = (value as { text?: unknown }).text;
    return typeof text === "string" ? text : "";
  }
  return "";
}

/**
 * The transaction is already READ ONLY at Postgres. This second, conservative
 * query check protects callers that obtain a raw client and gives an immediate
 * application-level refusal for attempts to execute a mutation.
 */
function isDiagnosticReadOnlyQuery(value: unknown): boolean {
  const text = diagnosticQueryText(value).trim();
  if (!text || /\bfor\s+(?:no\s+key\s+update|key\s+share|update|share)\b/i.test(text)) return false;
  // Read-only transactions can still acquire session-level advisory locks.
  // They are lock-state mutations, not evidence reads, and must never pass the
  // application proxy even if the database permits them.
  if (/\b(?:pg_advisory_(?:xact_)?lock|pg_advisory_unlock(?:_all)?|nextval|setval)\s*\(/i.test(text)) return false;
  if (!/^(select|show|with)\b/i.test(text)) return false;
  // SELECT INTO creates a table; WITH can contain data-modifying CTEs. Reject
  // mutation verbs anywhere rather than trying to parse SQL in the app layer.
  return !/\b(insert|update|delete|merge|create|alter|drop|truncate|grant|revoke|copy|call|do|into)\b/i.test(text);
}

function diagnosticWriteError(operation: string): Error {
  return new Error(`Read-only diagnostic refused database operation: ${operation}`);
}

/** Bind Drizzle to the script's verified read-only transaction connection. */
function guardDiagnosticClient(client: PoolClient): PoolClient {
  return new Proxy(client, {
    get(target, prop) {
      if (prop === "query") {
        return (query: unknown, ...args: unknown[]): unknown => {
          if (!isDiagnosticReadOnlyQuery(query)) {
            suppressDiagnosticWrite("database", "PoolClient.query");
            throw diagnosticWriteError("PoolClient.query");
          }
          return Reflect.apply(target.query, target, [query, ...args]);
        };
      }
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as PoolClient;
}

function createPool(): Pool {
  const pool = new Pool(buildDatabasePoolConfig());

  // A pool-level error (e.g. the server dropping an idle connection) is emitted
  // as an 'error' event; with no listener Node treats it as an uncaught exception
  // and tears the process down. Guarded so dev HMR doesn't stack listeners.
  if (pool.listenerCount("error") === 0) {
    pool.on("error", (err) => {
      const code = (err as NodeJS.ErrnoException).code ?? "unknown";
      // Do not log a connection string or other adapter details from the driver.
      console.error("[db] idle client error", code);
    });
  }
  return pool;
}

function getPool(): Pool {
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    // Deferred on purpose: importing a route must not crash the whole build or
    // public page render in environments where no database is configured.
    throw new Error("DATABASE_URL is required");
  }

  let pool = globalForDb.__arenaNextJsPostgresqlPool;
  if (!pool) {
    pool = createPool();
    globalForDb.__arenaNextJsPostgresqlPool = pool;
  }
  return pool;
}

function getDb(): DbClient {
  const diagnosticClient = diagnosticDatabaseClient();
  if (diagnosticClient) {
    // Do not use the global cachedDb here: every route read must use the same
    // BEGIN READ ONLY connection as the probe, not another pool connection.
    return drizzle({ client: guardDiagnosticClient(diagnosticClient) }) as unknown as DbClient;
  }
  if (cachedDb) return cachedDb;
  cachedDb = drizzle(getPool());
  return cachedDb;
}

/**
 * Build a lazy handle that only resolves the real client on first property
 * access (i.e. when a query or pool method is actually used). Methods are bound
 * to the real client so Drizzle's internal `this` usage keeps working.
 */
function lazyClient<T extends object>(getClient: () => T, kind: "db" | "pool" = "db"): T {
  return new Proxy({} as T, {
    get(_target, prop) {
      // Never make the proxy look like a thenable; `await db` / `await pool`
      // must not trigger a connection or obscure the real client.
      if (prop === "then") return undefined;
      const method = String(prop);
      const readOnly = isDiagnosticReadOnly();
      if (readOnly && kind === "pool" && method === "query") {
        // Pool aliases are used by a few historical read adapters. Route those
        // reads through the probe's verified client too; never use another
        // connection or accidentally allow a pool write.
        const client = diagnosticDatabaseClient();
        if (!client) throw diagnosticWriteError("pool.query without diagnostic client");
        return (...args: unknown[]): unknown => {
          if (!isDiagnosticReadOnlyQuery(args[0])) {
            suppressDiagnosticWrite("database", "pool.query");
            throw diagnosticWriteError("pool.query");
          }
          return Reflect.apply(client.query, client, args);
        };
      }
      if (readOnly && kind === "db" && DIAGNOSTIC_DATABASE_WRITE_METHODS.has(method)) {
        suppressDiagnosticWrite("database", `db.${method}`);
        throw diagnosticWriteError(`db.${method}`);
      }
      if (readOnly && kind === "pool" && DIAGNOSTIC_POOL_WRITE_METHODS.has(method)) {
        suppressDiagnosticWrite("database", `pool.${method}`);
        throw diagnosticWriteError(`pool.${method}`);
      }

      const client = getClient();
      const value: unknown = Reflect.get(client, prop, client);
      return typeof value === "function" ? value.bind(client) : value;
    },
  });
}

/**
 * Lazy database handles. Importing this module never connects to Postgres and
 * never throws when DATABASE_URL is unset; the error is raised only when a
 * query actually touches `db` or `pool`.
 */
export const pool: Pool = lazyClient(getPool, "pool");
export const db: DbClient = lazyClient(getDb);

/**
 * Cheap round-trip used to keep a pooled connection warm during long-running
 * work (e.g. the 4-6 minute VA scan). Errors are swallowed on purpose: a failed
 * ping just means the pool will open a fresh connection on the next real query.
 */
export async function keepDbAlive(): Promise<void> {
  try {
    await db.execute(sql`SELECT 1`);
  } catch {
    /* ignore */
  }
}
