// rag/migrate.ts — apply migrations/*.sql in order. Idempotent DDL, so it is
// safe to re-run. `npm run rag:migrate`.
import fs from 'fs';
import path from 'path';
import { makePool } from './db.js';

const MIN_PGVECTOR = [0, 5, 0];

function cmpVersion(a: number[], b: number[]): number {
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) - (b[i] ?? 0);
  return 0;
}

async function main() {
  const pool = makePool();
  try {
    await pool.query('CREATE EXTENSION IF NOT EXISTS vector');
    const v = await pool.query(
      `SELECT extversion FROM pg_extension WHERE extname = 'vector'`,
    );
    const ver: string = v.rows[0]?.extversion ?? '0';
    const parsed = ver.split('.').map(n => parseInt(n, 10) || 0);
    console.log(`[rag/migrate] pgvector ${ver}`);
    if (cmpVersion(parsed, MIN_PGVECTOR) < 0) {
      throw new Error(
        `pgvector ${ver} lacks HNSW — need >= ${MIN_PGVECTOR.join('.')}. ` +
        `Upgrade the extension (local: pgvector/pgvector:pg15 image; Supabase: enable latest).`,
      );
    }

    // headroom for the HNSW build
    await pool.query(`SET maintenance_work_mem = '256MB'`);

    const dir = path.resolve(process.cwd(), 'migrations');
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.sql')).sort();
    for (const f of files) {
      const sql = fs.readFileSync(path.join(dir, f), 'utf-8');
      process.stdout.write(`[rag/migrate] applying ${f} ... `);
      const t = Date.now();
      await pool.query(sql);
      console.log(`ok (${Date.now() - t}ms)`);
    }
    console.log('[rag/migrate] done');
  } finally {
    await pool.end();
  }
}

main().catch(err => {
  console.error('[rag/migrate] FAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
