import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { sql } from "drizzle-orm";
import { buildDatabasePoolConfig } from "./config";

type DbClient = ReturnType<typeof drizzle>;

const globalForDb = globalThis as typeof globalThis & {
  __arenaNextJsPostgresqlPool?: Pool;
};

let cachedDb: DbClient | undefined;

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
  if (cachedDb) return cachedDb;
  cachedDb = drizzle(getPool());
  return cachedDb;
}

/**
 * Build a lazy handle that only resolves the real client on first property
 * access (i.e. when a query or pool method is actually used). Methods are bound
 * to the real client so Drizzle's internal `this` usage keeps working.
 */
function lazyClient<T extends object>(getClient: () => T): T {
  return new Proxy({} as T, {
    get(_target, prop) {
      // Never make the proxy look like a thenable; `await db` / `await pool`
      // must not trigger a connection or obscure the real client.
      if (prop === "then") return undefined;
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
export const pool: Pool = lazyClient(getPool);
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
