import { desc, eq } from "drizzle-orm";
import { isDiagnosticReadOnly, suppressDiagnosticWrite } from "@/lib/diagnosticReadOnly";
import type { V8SnapshotPayload, V8SnapshotRecord } from "./types";

function refuseDiagnosticSnapshotWrite(operation: string): void {
  if (!isDiagnosticReadOnly()) return;
  suppressDiagnosticWrite("database", operation);
  throw new Error(`Read-only diagnostic refused V8 snapshot ${operation}`);
}

export interface V8SnapshotStore {
  loadLatest(key: string): Promise<V8SnapshotRecord | null>;
  loadById(id: string): Promise<V8SnapshotRecord | null>;
  insert(record: Omit<V8SnapshotRecord, "id">): Promise<V8SnapshotRecord>;
  /** Serialize generation for one season/league/matchweek across app instances. */
  withLock<T>(key: string, operation: () => Promise<T>): Promise<T>;
}

function clonePayload(payload: V8SnapshotPayload): V8SnapshotPayload {
  return JSON.parse(JSON.stringify(payload)) as V8SnapshotPayload;
}

function cloneQuoteProvenance(
  value: V8SnapshotRecord["quoteProvenance"],
): V8SnapshotRecord["quoteProvenance"] {
  return value == null
    ? null
    : JSON.parse(JSON.stringify(value)) as NonNullable<V8SnapshotRecord["quoteProvenance"]>;
}

function validPayload(value: unknown): value is V8SnapshotPayload {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const payload = value as Partial<V8SnapshotPayload>;
  return payload.schemaVersion === 1 &&
    typeof payload.week === "number" && typeof payload.season === "string" &&
    typeof payload.leagueSlug === "string" && typeof payload.generatedAt === "string" &&
    typeof payload.earliestKickoffAt === "string" && typeof payload.cutoffAt === "string" &&
    Array.isArray(payload.rows) && !!payload.causalObservedAt &&
    typeof payload.causalObservedAt === "object" &&
    Number.isFinite(Date.parse(payload.generatedAt)) &&
    Number.isFinite(Date.parse(payload.earliestKickoffAt)) &&
    Number.isFinite(Date.parse(payload.cutoffAt));
}

function parsePayload(value: unknown): V8SnapshotPayload | null {
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return validPayload(value) ? clonePayload(value) : null;
}

/**
 * Process-local store used only outside production when no database is
 * configured. It has the same cutoff, versioning, and single-flight semantics;
 * production deliberately does not silently fall back to it.
 */
export class MemoryV8SnapshotStore implements V8SnapshotStore {
  private records = new Map<string, V8SnapshotRecord[]>();
  private locks = new Map<string, Promise<void>>();
  private nextId = 1;

  async loadLatest(key: string): Promise<V8SnapshotRecord | null> {
    const rows = this.records.get(key) ?? [];
    const row = rows[rows.length - 1];
    return row ? {
      ...row,
      payload: clonePayload(row.payload),
      quoteProvenance: cloneQuoteProvenance(row.quoteProvenance),
    } : null;
  }

  async loadById(id: string): Promise<V8SnapshotRecord | null> {
    for (const rows of this.records.values()) {
      const row = rows.find((candidate) => candidate.id === id);
      if (row) return {
        ...row,
        payload: clonePayload(row.payload),
        quoteProvenance: cloneQuoteProvenance(row.quoteProvenance),
      };
    }
    return null;
  }

  async insert(record: Omit<V8SnapshotRecord, "id">): Promise<V8SnapshotRecord> {
    refuseDiagnosticSnapshotWrite("insert");
    const saved: V8SnapshotRecord = {
      ...record,
      id: `memory-${this.nextId++}`,
      payload: clonePayload(record.payload),
      quoteProvenance: cloneQuoteProvenance(record.quoteProvenance),
    };
    const rows = this.records.get(record.key) ?? [];
    rows.push(saved);
    rows.sort((a, b) =>
      Date.parse(a.payload.generatedAt) - Date.parse(b.payload.generatedAt) ||
      a.id.localeCompare(b.id, undefined, { numeric: true })
    );
    this.records.set(record.key, rows);
    return {
      ...saved,
      payload: clonePayload(saved.payload),
      quoteProvenance: cloneQuoteProvenance(saved.quoteProvenance),
    };
  }

  async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    refuseDiagnosticSnapshotWrite("advisory lock");
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const tail = previous.then(() => gate);
    this.locks.set(key, tail);
    await previous;
    try {
      return await operation();
    } finally {
      release();
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }

  clear(): void {
    this.records.clear();
    this.locks.clear();
    this.nextId = 1;
  }
}

/** Postgres-backed append-only store used whenever DATABASE_URL is present. */
export class PostgresV8SnapshotStore implements V8SnapshotStore {
  private async table() {
    const [{ db }, { v8CausalSnapshots }] = await Promise.all([
      import("@/db"),
      import("@/db/schema"),
    ]);
    return { db, table: v8CausalSnapshots };
  }

  private toRecord(row: {
    id: number;
    snapshotKey: string;
    payload: unknown;
    quoteProvenance: unknown;
  }): V8SnapshotRecord | null {
    const payload = parsePayload(row.payload);
    if (!payload) return null;
    return {
      id: String(row.id),
      key: row.snapshotKey,
      payload,
      quoteProvenance: Array.isArray(row.quoteProvenance)
        ? row.quoteProvenance as NonNullable<V8SnapshotRecord["quoteProvenance"]>
        : null,
    };
  }

  async loadLatest(key: string): Promise<V8SnapshotRecord | null> {
    const { db, table } = await this.table();
    const rows = await db.select().from(table)
      .where(eq(table.snapshotKey, key))
      .orderBy(desc(table.generatedAt), desc(table.id))
      .limit(1);
    return rows[0] ? this.toRecord(rows[0]) : null;
  }

  async loadById(id: string): Promise<V8SnapshotRecord | null> {
    if (!/^\d+$/.test(id)) return null;
    const numericId = Number(id);
    if (!Number.isSafeInteger(numericId) || numericId <= 0) return null;
    const { db, table } = await this.table();
    const rows = await db.select().from(table)
      .where(eq(table.id, numericId))
      .limit(1);
    return rows[0] ? this.toRecord(rows[0]) : null;
  }

  async insert(record: Omit<V8SnapshotRecord, "id">): Promise<V8SnapshotRecord> {
    refuseDiagnosticSnapshotWrite("insert");
    const { db, table } = await this.table();
    const payload = clonePayload(record.payload);
    const [row] = await db.insert(table).values({
      snapshotKey: record.key,
      season: payload.season,
      matchweek: payload.week,
      leagueSlug: payload.leagueSlug,
      generatedAt: new Date(payload.generatedAt),
      earliestKickoffAt: new Date(payload.earliestKickoffAt),
      cutoffAt: new Date(payload.cutoffAt),
      payload,
      quoteProvenance: record.quoteProvenance ?? null,
    }).returning({
      id: table.id,
      snapshotKey: table.snapshotKey,
      payload: table.payload,
      quoteProvenance: table.quoteProvenance,
    });
    if (!row) throw new Error("V8 causal snapshot insert returned no row");
    const saved = this.toRecord(row);
    if (!saved) throw new Error("V8 causal snapshot insert returned an invalid payload");
    return saved;
  }

  async withLock<T>(key: string, operation: () => Promise<T>): Promise<T> {
    refuseDiagnosticSnapshotWrite("advisory lock");
    const { pool } = await import("@/db");
    const client = await pool.connect();
    let locked = false;
    try {
      await client.query("SELECT pg_advisory_lock(hashtext($1))", [key]);
      locked = true;
      return await operation();
    } finally {
      if (locked) {
        try {
          await client.query("SELECT pg_advisory_unlock(hashtext($1))", [key]);
        } catch (error) {
          console.error("V8 causal snapshot advisory unlock failed", error);
        }
      }
      client.release();
    }
  }
}

let memoryStore: MemoryV8SnapshotStore | null = null;
let postgresStore: PostgresV8SnapshotStore | null = null;

export function getV8SnapshotStore(): V8SnapshotStore {
  if (isDiagnosticReadOnly() && !process.env.DATABASE_URL?.trim()) {
    throw new Error("Diagnostic V8 snapshot reads require DATABASE_URL; in-memory fallback is prohibited.");
  }
  if (process.env.DATABASE_URL?.trim()) {
    postgresStore ??= new PostgresV8SnapshotStore();
    return postgresStore;
  }
  if (process.env.NODE_ENV === "production") {
    throw new Error("V8 causal snapshot store requires DATABASE_URL in production");
  }
  memoryStore ??= new MemoryV8SnapshotStore();
  return memoryStore;
}

/** Test/development isolation hook; never called by a request handler. */
export function resetV8SnapshotStoreForTests(): void {
  memoryStore?.clear();
  memoryStore = null;
  postgresStore = null;
}
