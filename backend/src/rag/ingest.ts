// rag/ingest.ts — load -> chunk -> embed -> upsert into public.clinic_documents.
//
//   npm run rag:ingest -- --source clinic_policy
//   npm run rag:ingest -- --source all --truncate
//   npm run rag:ingest -- --source medquad --limit 5000
import { makePool } from './db.js';
import { embedPassages } from './embed.js';
import { ragConfig } from './config.js';
import { Loader, RawChunk } from './loaders/types.js';
import { clinicPolicyLoader } from './loaders/clinicPolicy.js';
import { medquadLoader } from './loaders/medquad.js';
import { mtsamplesLoader } from './loaders/mtsamples.js';

const LOADERS: Record<string, Loader> = {
  clinic_policy: clinicPolicyLoader,
  medquad: medquadLoader,
  mtsamples: mtsamplesLoader,
};

function parseArgs(argv: string[]) {
  const a: { source: string; truncate: boolean; limit?: number } = { source: 'clinic_policy', truncate: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--source') a.source = argv[++i];
    else if (argv[i] === '--truncate') a.truncate = true;
    else if (argv[i] === '--limit') a.limit = parseInt(argv[++i], 10);
  }
  return a;
}

const rowId = (c: RawChunk) => `${c.source}:${c.docId}:${c.chunkIndex}`;

async function upsertBatch(pool: ReturnType<typeof makePool>, rows: RawChunk[], vectors: string[]) {
  const cols = 10;
  const values: string[] = [];
  const params: unknown[] = [];
  rows.forEach((c, i) => {
    const b = i * cols;
    values.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8},$${b + 9},$${b + 10}::vector)`);
    params.push(
      rowId(c), c.docId, c.source, c.section, c.title, c.url,
      c.chunkIndex, c.content, Math.ceil(c.content.length / 4), vectors[i],
    );
  });
  await pool.query(
    `INSERT INTO public.clinic_documents
       (id, doc_id, source, section, title, url, chunk_index, content, token_count, embedding)
     VALUES ${values.join(',')}
     ON CONFLICT (id) DO UPDATE SET
       doc_id = EXCLUDED.doc_id, source = EXCLUDED.source, section = EXCLUDED.section,
       title = EXCLUDED.title, url = EXCLUDED.url, chunk_index = EXCLUDED.chunk_index,
       content = EXCLUDED.content, token_count = EXCLUDED.token_count,
       embedding = EXCLUDED.embedding`,
    params,
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const names = args.source === 'all' ? Object.keys(LOADERS) : args.source.split(',');
  for (const n of names) if (!LOADERS[n]) throw new Error(`unknown source "${n}" (have: ${Object.keys(LOADERS).join(', ')}, all)`);

  const pool = makePool();
  try {
    if (args.truncate) {
      const scope = args.source === 'all' ? '' : ` WHERE source = ANY($1)`;
      await pool.query(`DELETE FROM public.clinic_documents${scope}`, args.source === 'all' ? [] : [names]);
      console.log(`[rag/ingest] cleared existing rows for: ${args.source}`);
    }

    let grandTotal = 0;
    for (const name of names) {
      const t0 = Date.now();
      const chunks = await LOADERS[name].load({ limit: args.limit });
      if (!chunks.length) { console.log(`[rag/ingest] ${name}: 0 chunks`); continue; }
      console.log(`[rag/ingest] ${name}: ${chunks.length} chunks — embedding...`);

      const insertBatch = ragConfig.insertBatchSize;
      for (let i = 0; i < chunks.length; i += insertBatch) {
        const slice = chunks.slice(i, i + insertBatch);
        const vectors = await embedPassages(slice.map(c => c.content));
        await upsertBatch(pool, slice, vectors);
        process.stdout.write(`\r[rag/ingest] ${name}: ${Math.min(i + insertBatch, chunks.length)}/${chunks.length}`);
      }
      console.log(`\n[rag/ingest] ${name}: done (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
      grandTotal += chunks.length;
    }

    const { rows } = await pool.query(
      `SELECT source, count(*)::int AS n FROM public.clinic_documents GROUP BY source ORDER BY source`,
    );
    console.log('[rag/ingest] corpus now:');
    for (const r of rows) console.log(`   ${r.source.padEnd(16)} ${r.n}`);
    console.log(`[rag/ingest] ingested ${grandTotal} chunks this run`);
  } finally {
    await pool.end();
  }
}

main().catch(err => {
  console.error('\n[rag/ingest] FAILED:', err instanceof Error ? err.stack : err);
  process.exit(1);
});
