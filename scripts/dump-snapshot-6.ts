import dotenv from "dotenv";
dotenv.config({ path: ".env.local", quiet: true });
dotenv.config({ path: ".env", quiet: true });

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { pool } from "../src/db";
import { v8CausalSnapshots } from "../src/db/schema";

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error("FATAL: DATABASE_URL is missing from environment.");
    process.exit(1);
  }
  
  const db = drizzle(pool);
  // DB ID 6 corresponds to the UI's "Snapshot 7" generated at 15:26 UTC
  const row = await db.select().from(v8CausalSnapshots).where(eq(v8CausalSnapshots.id, 6)).limit(1);
  
  if (row.length === 0) {
    console.log("No snapshot found with ID 6.");
  } else {
    console.log("--- RAW QUOTE PROVENANCE ---");
    console.log(JSON.stringify(row[0].quoteProvenance, null, 2));
    console.log("----------------------------");
  }
  
  await pool.end();
}

main().catch((err) => {
  console.error("Script failed:", err);
  process.exit(1);
});
