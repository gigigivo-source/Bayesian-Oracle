import { describe, expect, it } from "vitest";
import { buildDatabasePoolConfig, normalizeDatabaseUrl } from "./config";

describe("database connection configuration", () => {
  it("requires a configured PostgreSQL URL", () => {
    expect(() => normalizeDatabaseUrl(undefined)).toThrow("DATABASE_URL is required");
    expect(() => normalizeDatabaseUrl("   ")).toThrow("DATABASE_URL is required");
    expect(() => normalizeDatabaseUrl("https://db.example.test/app")).toThrow(/postgres/);
  });

  it("keeps the local Termux URL local and does not require TLS", () => {
    const url = "postgresql://oracle:local-pass@localhost:5432/app_db";
    expect(normalizeDatabaseUrl(url)).toBe(url);
    expect(
      buildDatabasePoolConfig({ DATABASE_URL: url, PGPOOL_MAX: "3" }),
    ).toMatchObject({
      connectionString: url,
      max: 3,
      connectionTimeoutMillis: 10_000,
      statement_timeout: 15_000,
      application_name: "gigi-givo-oracle",
    });
  });

  it("forces verified TLS for remote Neon/PostgreSQL URLs", () => {
    const normalized = normalizeDatabaseUrl(
      "postgresql://oracle:secret@ep-example.neon.tech/oracle?sslmode=require&application_name=oracle",
    );
    const parsed = new URL(normalized);

    expect(parsed.searchParams.get("sslmode")).toBe("verify-full");
    expect(parsed.searchParams.get("application_name")).toBe("oracle");
    expect(parsed.searchParams.get("ssl")).toBeNull();
    expect(parsed.searchParams.get("uselibpqcompat")).toBeNull();
    expect(decodeURIComponent(parsed.password)).toBe("secret");
  });

  it.each([
    "postgresql://oracle:secret@db.example.test/oracle?sslmode=disable",
    "postgresql://oracle:secret@db.example.test/oracle?sslmode=no-verify",
    "postgresql://oracle:secret@db.example.test/oracle?ssl=false",
    "postgresql://oracle:secret@db.example.test/oracle?ssl=0",
    "postgresql://oracle:secret@db.example.test/oracle?ssl=disable",
    "postgresql://oracle:secret@db.example.test/oracle?ssl=off",
  ])("rejects explicitly insecure remote TLS settings", (url) => {
    expect(() => normalizeDatabaseUrl(url)).toThrow(/must not disable TLS/);
  });

  it("does not include a supplied database secret in URL validation errors", () => {
    expect(() => normalizeDatabaseUrl("postgresql://user:top-secret@"))
      .toThrow(/DATABASE_URL/);
    try {
      normalizeDatabaseUrl("postgresql://user:top-secret@");
    } catch (error) {
      expect(String(error)).not.toContain("top-secret");
    }
  });

  it.each([
    ["PGPOOL_MAX", "0"],
    ["PGPOOL_MAX", "21"],
    ["PGCONNECT_TIMEOUT_MS", "NaN"],
    ["PGSTATEMENT_TIMEOUT_MS", "500000"],
  ])("rejects invalid pool setting %s=%s", (name, value) => {
    expect(() => buildDatabasePoolConfig({
      DATABASE_URL: "postgresql://oracle@localhost:5432/app_db",
      [name]: value,
    })).toThrow(name);
  });
});
