-- 001_rag_hybrid.sql
-- Upgrades public.clinic_documents from a 7-row toy store into a hybrid-search
-- knowledge base: provenance columns, a generated tsvector for lexical search,
-- an HNSW ANN index for dense search, and a GIN index for the tsvector.
--
-- Idempotent: safe to run repeatedly. Run via `npm run rag:migrate`.

CREATE EXTENSION IF NOT EXISTS vector;

-- ── provenance / chunk metadata ──────────────────────────────────────────────
ALTER TABLE public.clinic_documents ADD COLUMN IF NOT EXISTS doc_id      text;
ALTER TABLE public.clinic_documents ADD COLUMN IF NOT EXISTS source      text;
ALTER TABLE public.clinic_documents ADD COLUMN IF NOT EXISTS title       text;
ALTER TABLE public.clinic_documents ADD COLUMN IF NOT EXISTS url         text;
ALTER TABLE public.clinic_documents ADD COLUMN IF NOT EXISTS chunk_index int DEFAULT 0;
ALTER TABLE public.clinic_documents ADD COLUMN IF NOT EXISTS token_count int;
ALTER TABLE public.clinic_documents ADD COLUMN IF NOT EXISTS created_at  timestamptz DEFAULT now();

-- backfill source for any legacy rows so filters behave
UPDATE public.clinic_documents SET source = 'clinic_policy' WHERE source IS NULL;

-- ── lexical search column (generated, always in sync) ────────────────────────
ALTER TABLE public.clinic_documents
  ADD COLUMN IF NOT EXISTS tsv tsvector
  GENERATED ALWAYS AS (
    to_tsvector('english', coalesce(title, '') || ' ' || coalesce(content, ''))
  ) STORED;

-- ── indexes ─────────────────────────────────────────────────────────────────
-- Dense ANN. Cosine ops match the normalized bge-small-en-v1.5 embeddings and
-- the `<=>` operator used by the retriever.
CREATE INDEX IF NOT EXISTS clinic_documents_embedding_hnsw
  ON public.clinic_documents USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- Lexical.
CREATE INDEX IF NOT EXISTS clinic_documents_tsv_gin
  ON public.clinic_documents USING gin (tsv);

-- Metadata filters.
CREATE INDEX IF NOT EXISTS clinic_documents_section_idx ON public.clinic_documents (section);
CREATE INDEX IF NOT EXISTS clinic_documents_source_idx  ON public.clinic_documents (source);
CREATE INDEX IF NOT EXISTS clinic_documents_doc_idx     ON public.clinic_documents (doc_id, chunk_index);

ANALYZE public.clinic_documents;
