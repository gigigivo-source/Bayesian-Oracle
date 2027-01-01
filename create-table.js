require('dotenv').config({ path: '.env.local' });
const { Pool } = require('pg');

const pool = new Pool({ connectionString: process.env.DATABASE_URL });

async function run() {
  try {
    console.log('Connecting to database...');
    await pool.query(`
      CREATE TABLE IF NOT EXISTS v8_causal_snapshots (
          id serial PRIMARY KEY NOT NULL,
          snapshot_key text NOT NULL,
          season text NOT NULL,
          matchweek integer NOT NULL,
          league_slug text NOT NULL,
          generated_at timestamp with time zone NOT NULL,
          earliest_kickoff_at timestamp with time zone NOT NULL,
          cutoff_at timestamp with time zone NOT NULL,
          payload jsonb NOT NULL,
          created_at timestamp with time zone DEFAULT now() NOT NULL,
          CONSTRAINT v8_causal_snapshots_cutoff_check CHECK (generated_at < cutoff_at),
          CONSTRAINT v8_causal_snapshots_lock_check CHECK (cutoff_at = earliest_kickoff_at - interval '1 hour')
      );
      CREATE UNIQUE INDEX IF NOT EXISTS v8_causal_snapshots_key_generated_uidx ON v8_causal_snapshots (snapshot_key, generated_at);
      CREATE INDEX IF NOT EXISTS v8_causal_snapshots_key_idx ON v8_causal_snapshots (snapshot_key, generated_at);
    `);
    console.log('✅ SUCCESS: v8_causal_snapshots table and indexes created!');
  } catch (err) {
    console.error('❌ ERROR:', err.message);
  } finally {
    await pool.end();
  }
}
run();
