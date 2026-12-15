import { resolve } from "node:path";
import { config as loadEnv } from "dotenv";
import { defineConfig } from "drizzle-kit";
import { normalizeDatabaseUrl } from "./src/db/config";

// Next loads both files at runtime. Load the same local configuration for the
// Drizzle CLI, while preserving values already supplied by the shell/host.
loadEnv({ path: resolve(process.cwd(), ".env.local"), override: false });
loadEnv({ path: resolve(process.cwd(), ".env"), override: false });

const url = normalizeDatabaseUrl(process.env.DATABASE_URL);

export default defineConfig({
  dialect: "postgresql",
  schema: "./src/db/schema.ts",
  out: "./drizzle",
  dbCredentials: { url },
  // Keep db:push reviewable and make destructive drift prompts explicit.
  strict: true,
  verbose: true,
});
