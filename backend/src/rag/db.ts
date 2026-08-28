// rag/db.ts — one place that knows how to build a pg Pool from env.
// Mirrors the connection logic in src/index.ts (DATABASE_URL first, then
// discrete DB_* vars, Supabase gets relaxed SSL).
import { Pool } from 'pg';
import dotenv from 'dotenv';
import path from 'path';

dotenv.config({ path: path.resolve(process.cwd(), '.env') });
dotenv.config({ path: path.resolve(process.cwd(), '../.env') });

const isSupabaseHost = (host?: string) =>
  !!host && (host.includes('supabase.co') || host.includes('pooler.supabase.com'));

export function makePool(): Pool {
  if (process.env.DATABASE_URL) {
    return new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: process.env.DATABASE_URL.includes('supabase') ? { rejectUnauthorized: false } : false,
    });
  }
  return new Pool({
    host:     process.env.DB_HOST     || 'localhost',
    port:     parseInt(process.env.DB_PORT || '5432'),
    database: process.env.DB_NAME     || 'clinic_db',
    user:     process.env.DB_USER     || 'postgres',
    password: process.env.DB_PASSWORD || 'postgres',
    ssl:      isSupabaseHost(process.env.DB_HOST) ? { rejectUnauthorized: false } : false,
  });
}

// Shared singleton for the request path (retriever). CLIs make their own.
let shared: Pool | null = null;
export function sharedPool(): Pool {
  if (!shared) shared = makePool();
  return shared;
}
