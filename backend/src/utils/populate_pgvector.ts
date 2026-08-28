// populate_pgvector.ts — compatibility shim.
//
// The real ingestion pipeline now lives in src/rag/ingest.ts (chunking, hybrid
// schema, batched embeddings). This file is kept so the long-standing hint
// `npx tsx src/utils/populate_pgvector.ts` still works — it just ingests the
// hand-authored clinic knowledge base.
//
// For the full corpus use:  npm run rag:migrate && npm run rag:ingest -- --source all
import { spawnSync } from 'child_process';

console.log('[populate_pgvector] delegating to rag/ingest.ts (--source clinic_policy)\n');

const res = spawnSync('npx', ['tsx', 'src/rag/ingest.ts', '--source', 'clinic_policy'], {
  stdio: 'inherit',
  shell: true,
  cwd: process.cwd(),
});

process.exit(res.status ?? 0);
