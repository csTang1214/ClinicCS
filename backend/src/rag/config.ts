// rag/config.ts — single source of truth for RAG tunables.
// Everything is overridable via env (see .env.example). Defaults are chosen to
// be sane for a ~25-50k chunk corpus on a single Postgres instance.

const num = (v: string | undefined, d: number) => {
  const n = v == null ? NaN : Number(v);
  return Number.isFinite(n) ? n : d;
};
const bool = (v: string | undefined, d: boolean) =>
  v == null ? d : /^(1|true|yes|on)$/i.test(v);

export const ragConfig = {
  // ── models ────────────────────────────────────────────────────────────────
  embedModel:    process.env.RAG_EMBED_MODEL    || 'Xenova/bge-small-en-v1.5',
  rerankerModel: process.env.RAG_RERANKER_MODEL || 'Xenova/ms-marco-MiniLM-L-6-v2',
  rerank:        bool(process.env.RAG_RERANK, true),

  // bge-small wants a query-side instruction; passages get none.
  // Set RAG_QUERY_PREFIX="" to disable.
  queryPrefix:
    process.env.RAG_QUERY_PREFIX ??
    'Represent this sentence for searching relevant passages: ',

  // ── retrieval fan-out ─────────────────────────────────────────────────────
  kDense:  num(process.env.RAG_K_DENSE, 20),   // ANN candidates
  kSparse: num(process.env.RAG_K_SPARSE, 20),  // lexical candidates
  kFused:  num(process.env.RAG_K_FUSED, 30),   // after RRF, before rerank
  topN:    num(process.env.RAG_TOP_N, 5),      // final chunks into context

  rrfK:       num(process.env.RAG_RRF_K, 60),  // RRF smoothing constant
  hnswEfSearch: num(process.env.RAG_HNSW_EF_SEARCH, 80),

  // ── section pre-filter ────────────────────────────────────────────────────
  // 'soft'  : filter by intent-mapped section, fall back to global if weak
  // 'hard'  : always filter (legacy behaviour)
  // 'off'   : never filter
  sectionFilter: (process.env.RAG_SECTION_FILTER || 'soft') as 'soft' | 'hard' | 'off',
  minRrf: num(process.env.RAG_MIN_RRF, 0.02),  // "weak result" threshold for soft mode

  // ── context builder ───────────────────────────────────────────────────────
  contextMaxTokens: num(process.env.RAG_CONTEXT_MAX_TOKENS, 1200),

  // ── ingestion ─────────────────────────────────────────────────────────────
  chunkTargetTokens:  num(process.env.RAG_CHUNK_TOKENS, 320),
  chunkOverlapTokens: num(process.env.RAG_CHUNK_OVERLAP, 48),
  qaMaxTokens:        num(process.env.RAG_QA_MAX_TOKENS, 450), // Q&A split threshold
  embedBatchSize:     num(process.env.RAG_EMBED_BATCH, 32),
  insertBatchSize:    num(process.env.RAG_INSERT_BATCH, 200),

  // ── query-embedding cache (Redis) ─────────────────────────────────────────
  queryCacheTtlSec: num(process.env.RAG_QCACHE_TTL, 3600),
};

export type RagConfig = typeof ragConfig;
