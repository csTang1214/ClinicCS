// rag/retrieve.ts — the retrieval pipeline.
//
//   embed query
//     -> hybrid search  (dense HNSW  +  lexical tsvector)  fused with RRF
//     -> cross-encoder rerank
//     -> top-N  -> token-budgeted context string with provenance
//
// Exposed to the rest of the app only through src/utils/pgvector_queries.ts.
import type { Pool } from 'pg';
import { ragConfig } from './config.js';
import { embedQuery } from './embed.js';
import { rerank, sigmoid } from './rerank.js';

export interface RetrievedChunk {
  id: string;
  docId: string;
  section: string;
  title: string | null;
  source: string;
  url: string | null;
  content: string;
  rrf: number;
  score: number;      // rerank score (sigmoid); == rrf when rerank disabled
}

export interface RetrieveOptions {
  query: string;
  sections?: string[];        // intent-mapped; honoured per ragConfig.sectionFilter
  topN?: number;
}

const HYBRID_SQL = `
WITH params AS (
  SELECT $1::vector AS qv, websearch_to_tsquery('english', $2) AS qq
),
dense AS (
  SELECT id, row_number() OVER (ORDER BY embedding <=> (SELECT qv FROM params)) AS r
  FROM public.clinic_documents
  WHERE ($3::text[] IS NULL OR section = ANY($3))
  ORDER BY embedding <=> (SELECT qv FROM params)
  LIMIT $4
),
sparse AS (
  SELECT id, row_number() OVER (ORDER BY ts_rank_cd(tsv, (SELECT qq FROM params)) DESC) AS r
  FROM public.clinic_documents
  WHERE tsv @@ (SELECT qq FROM params)
    AND ($3::text[] IS NULL OR section = ANY($3))
  ORDER BY ts_rank_cd(tsv, (SELECT qq FROM params)) DESC
  LIMIT $5
),
fused AS (
  SELECT COALESCE(d.id, s.id) AS id,
         COALESCE(1.0 / ($6 + d.r), 0) + COALESCE(1.0 / ($6 + s.r), 0) AS rrf
  FROM dense d FULL OUTER JOIN sparse s USING (id)
)
SELECT c.id, c.doc_id, c.section, c.title, c.source, c.url, c.content,
       c.token_count, f.rrf
FROM fused f
JOIN public.clinic_documents c USING (id)
ORDER BY f.rrf DESC
LIMIT $7`;

interface Candidate extends RetrievedChunk { tokenCount: number }

// ── optional retrieval trace (off by default, zero cost in prod) ─────────────
export interface RetrieveTrace {
  query: string;
  sections: string[] | null;
  usedGlobalFallback: boolean;
  candidateCount: number;
  chunks: RetrievedChunk[];
  ms: number;
}
let traceSink: ((t: RetrieveTrace) => void) | null = null;
/** Install a sink to observe every retrieve() call (used by the agent eval). */
export function setRetrieveTrace(fn: ((t: RetrieveTrace) => void) | null): void {
  traceSink = fn;
}

async function runHybrid(
  pool: Pool,
  qvec: string,
  query: string,
  sections: string[] | null,
): Promise<Candidate[]> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL hnsw.ef_search = ${Math.round(ragConfig.hnswEfSearch)}`);
    const { rows } = await client.query(HYBRID_SQL, [
      qvec, query, sections,
      ragConfig.kDense, ragConfig.kSparse, ragConfig.rrfK, ragConfig.kFused,
    ]);
    await client.query('COMMIT');
    return rows.map((r: any) => ({
      id: r.id, docId: r.doc_id, section: r.section, title: r.title,
      source: r.source, url: r.url, content: r.content,
      tokenCount: r.token_count ?? Math.ceil((r.content?.length ?? 0) / 4),
      rrf: parseFloat(r.rrf), score: parseFloat(r.rrf),
    }));
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch { /* ignore */ }
    throw err;
  } finally {
    client.release();
  }
}

/** Full pipeline. Returns reranked top-N chunks (best first). */
export async function retrieve(pool: Pool, opts: RetrieveOptions): Promise<RetrievedChunk[]> {
  const t0 = Date.now();
  const topN = opts.topN ?? ragConfig.topN;
  const wanted = opts.sections?.length ? opts.sections : null;
  const mode = ragConfig.sectionFilter;

  const qvec = await embedQuery(opts.query);

  // section pre-filter per mode, with a soft fallback to global
  const sections: string[] | null = mode === 'off' ? null : wanted;
  let candidates = await runHybrid(pool, qvec, opts.query, sections);
  let usedGlobalFallback = false;

  if (mode === 'soft' && sections) {
    const weak = candidates.length < topN ||
      (candidates[0]?.rrf ?? 0) < ragConfig.minRrf;
    if (weak) {
      usedGlobalFallback = true;
      const global = await runHybrid(pool, qvec, opts.query, null);
      // merge, keeping best rrf per id
      const byId = new Map<string, Candidate>();
      for (const c of [...candidates, ...global]) {
        const prev = byId.get(c.id);
        if (!prev || c.rrf > prev.rrf) byId.set(c.id, c);
      }
      candidates = [...byId.values()].sort((a, b) => b.rrf - a.rrf).slice(0, ragConfig.kFused);
    }
  }

  let result: RetrievedChunk[] = [];
  if (candidates.length > 0) {
    const ranked = await rerank<Candidate>(opts.query, candidates, topN);
    result = ranked.map(({ item, score }): RetrievedChunk => {
      const { tokenCount, ...chunk } = item;
      return { ...chunk, score: ragConfig.rerank ? sigmoid(score) : item.rrf };
    });
  }

  traceSink?.({
    query: opts.query,
    sections,
    usedGlobalFallback,
    candidateCount: candidates.length,
    chunks: result,
    ms: Date.now() - t0,
  });
  return result;
}

const SENTINEL = 'No relevant information found in the clinic database.';

/** Format reranked chunks into an LLM context block, within a token budget. */
export function buildContext(chunks: RetrievedChunk[]): string {
  if (!chunks.length) return SENTINEL;

  const budget = ragConfig.contextMaxTokens;
  const kept: string[] = [];
  let used = 0;

  for (const c of chunks) {
    // skip near-duplicate of something already included
    if (kept.some(k => k.includes(c.content) || c.content.includes(k.split('\n').slice(1).join('\n')))) continue;
    const cost = Math.ceil(c.content.length / 4) + 12; // + header
    if (used + cost > budget && kept.length) break;
    const label = [c.section, c.title].filter(Boolean).join(' · ');
    kept.push(`[${label}] (source: ${c.source})\n${c.content}`);
    used += cost;
  }

  return `Relevant clinic information:\n\n${kept.join('\n\n---\n\n')}`;
}

export { SENTINEL as NO_CONTEXT_SENTINEL };
