import { describe, expect, it, vi } from "vitest";
import type { PoolClient } from "pg";
import { proveDiagnosticTransaction } from "./diagnosticTransactionProof";

function textOf(query: unknown): string {
  return typeof query === "string" ? query : String((query as { text?: unknown })?.text ?? "");
}

function postgresError(message: string, code = "25006"): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

function fakeClient(
  query: (text: string, params?: readonly unknown[]) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number }>,
): { client: PoolClient; calls: string[] } {
  const calls: string[] = [];
  const client = {
    query: vi.fn(async (rawQuery: unknown, params?: readonly unknown[]) => {
      const text = textOf(rawQuery);
      calls.push(text);
      return query(text, params);
    }),
  } as unknown as PoolClient;
  return { client, calls };
}

function settingResult(): { rows: Array<{ setting: string }>; rowCount: number } {
  return { rows: [{ setting: "on" }], rowCount: 1 };
}

describe("PostgreSQL diagnostic transaction proof", () => {
  it("requires same-client 25006 refusals and clean savepoint rollback/release", async () => {
    const { client, calls } = fakeClient(async (text) => {
      if (text.includes("current_setting")) return settingResult();
      if (text.startsWith("UPDATE") || text.includes("FOR UPDATE")) {
        throw postgresError(`cannot execute ${text.split(" ")[0]} in a read-only transaction`);
      }
      return { rows: [], rowCount: 0 };
    });

    const proof = await proveDiagnosticTransaction(client, 42);

    expect(proof.passed).toBe(true);
    expect(proof.write_attempt.sqlstate).toBe("25006");
    expect(proof.locking_attempt?.sqlstate).toBe("25006");
    expect(calls).toEqual([
      "SELECT current_setting('transaction_read_only') AS setting",
      "SAVEPOINT diagnostic_write_probe",
      "UPDATE public.v8_causal_snapshots SET payload = payload WHERE FALSE",
      "ROLLBACK TO SAVEPOINT diagnostic_write_probe",
      "RELEASE SAVEPOINT diagnostic_write_probe",
      "SAVEPOINT diagnostic_lock_probe",
      "SELECT id FROM public.v8_causal_snapshots WHERE id = $1 FOR UPDATE",
      "ROLLBACK TO SAVEPOINT diagnostic_lock_probe",
      "RELEASE SAVEPOINT diagnostic_lock_probe",
      "SELECT current_setting('transaction_read_only') AS setting",
    ]);
  });

  it("does not run the locking probe or route when an UPDATE is unexpectedly allowed", async () => {
    const { client, calls } = fakeClient(async (text) => {
      if (text.includes("current_setting")) return settingResult();
      return { rows: [], rowCount: 0 };
    });

    const proof = await proveDiagnosticTransaction(client, 42);

    expect(proof.passed).toBe(false);
    expect(proof.write_attempt.outcome).toBe("unexpected_success");
    expect(proof.locking_attempt).toBeNull();
    expect(calls.some((text) => text.includes("FOR UPDATE"))).toBe(false);
    expect(calls).toContain("ROLLBACK TO SAVEPOINT diagnostic_write_probe");
  });

  it("stops before the locking probe when savepoint rollback fails", async () => {
    const { client, calls } = fakeClient(async (text) => {
      if (text.includes("current_setting")) return settingResult();
      if (text.startsWith("UPDATE")) throw postgresError("cannot execute UPDATE in a read-only transaction");
      if (text.startsWith("ROLLBACK")) throw postgresError("rollback failed", "25P02");
      return { rows: [], rowCount: 0 };
    });

    const proof = await proveDiagnosticTransaction(client, 42);

    expect(proof.passed).toBe(false);
    expect(proof.write_attempt.outcome).toBe("rollback_error");
    expect(calls.some((text) => text.includes("FOR UPDATE"))).toBe(false);
  });
});
