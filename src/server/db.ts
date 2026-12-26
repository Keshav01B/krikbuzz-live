import { PGlite } from '@electric-sql/pglite';
import { mkdirSync } from 'node:fs';
import pg from 'pg';

export interface Queryable { query<T = any>(sql: string, params?: unknown[]): Promise<T[]> }
export interface Db extends Queryable {
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email TEXT NOT NULL UNIQUE,
  name TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan','admin')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One row per match. The row lock on it is what orders balls, predictions and over starts.
CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  venue TEXT NOT NULL,
  teams JSONB NOT NULL,
  overs INT NOT NULL,
  state JSONB NOT NULL,
  last_seq INT NOT NULL DEFAULT 0,
  auto BOOLEAN NOT NULL DEFAULT TRUE,
  ticker TEXT,
  ticker_until TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Append-only log of deliveries. Scorecards are derived from it, never stored beside it.
CREATE TABLE IF NOT EXISTS balls (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  seq INT NOT NULL,
  game INT NOT NULL,
  innings INT NOT NULL,
  over INT NOT NULL,
  data JSONB NOT NULL,
  commentary TEXT,
  commentary_source TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, seq)
);
ALTER TABLE balls ADD COLUMN IF NOT EXISTS commentary_hi TEXT;
ALTER TABLE balls ADD COLUMN IF NOT EXISTS commentary_hi_source TEXT;
CREATE INDEX IF NOT EXISTS balls_game ON balls (match_id, game, seq);
CREATE TABLE IF NOT EXISTS predictions (
  id SERIAL PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  game INT NOT NULL,
  innings INT NOT NULL,
  over INT NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5','6-10','11+')),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','scored','void')),
  actual_runs INT,
  points INT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_id, match_id, game, innings, over)
);
CREATE INDEX IF NOT EXISTS predictions_over ON predictions (match_id, game, innings, over);
CREATE TABLE IF NOT EXISTS chat_messages (
  id SERIAL PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS chat_recent ON chat_messages (match_id, id DESC);
CREATE TABLE IF NOT EXISTS summaries (
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  game INT NOT NULL,
  innings INT NOT NULL,
  data JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, game, innings)
);
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY,
  match_id TEXT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
  keys JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- AI lines that passed validation, with names as placeholders, for when the LLM quota is spent.
CREATE TABLE IF NOT EXISTS commentary_lines (
  signature TEXT NOT NULL,
  template TEXT NOT NULL,
  PRIMARY KEY (signature, template)
);
CREATE TABLE IF NOT EXISTS llm_usage (day DATE NOT NULL, feature TEXT NOT NULL, calls INT NOT NULL, PRIMARY KEY (day, feature));
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value JSONB NOT NULL);
`;

/** Postgres when DATABASE_URL is set; otherwise PGlite, which is Postgres in-process, for local work and tests. */
export async function openDb(url: string, localDir: string | null = 'data/pg'): Promise<Db> {
  const db = url ? openPostgres(url) : await openPglite(localDir);
  await db.tx(async (q) => {
    if (url) await q.query('SELECT pg_advisory_xact_lock(727274)'); // two instances may boot together
    for (const statement of SCHEMA.replace(/--.*$/gm, '').split(';')) if (statement.trim()) await q.query(statement);
  });
  return db;
}

function openPostgres(url: string): Db {
  const pool = new pg.Pool({ connectionString: url, max: 10, connectionTimeoutMillis: 10_000 });
  pool.on('error', (e) => console.error('postgres pool', e.message));
  return {
    query: async (sql, params) => (await pool.query(sql, params as any[])).rows,
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const out = await fn({ query: async (sql, params) => (await client.query(sql, params as any[])).rows });
        await client.query('COMMIT');
        client.release();
        return out;
      } catch (e) {
        await client.query('ROLLBACK').then(() => client.release(), (err) => client.release(err));
        throw e;
      }
    },
    close: () => pool.end(),
  };
}

async function openPglite(dir: string | null): Promise<Db> {
  if (dir) mkdirSync(dir, { recursive: true });
  const lite = dir ? await PGlite.create(dir) : await PGlite.create();
  return {
    query: async (sql, params) => (await lite.query(sql, params as any[])).rows as any,
    tx: (fn) => lite.transaction((t) => fn({ query: async (sql, params) => (await t.query(sql, params as any[])).rows as any })) as any,
    close: () => lite.close(),
  };
}
