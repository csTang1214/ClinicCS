# chroma/ — deprecated

This directory (ChromaDB HTTP client, `add.py`, `delete.py`, `ClinicPolicy.txt`
chunker) was an early RAG experiment. It is **no longer used by the backend**.

The live retrieval path is Postgres + pgvector with hybrid search:

- schema / indexes … `backend/migrations/001_rag_hybrid.sql`
- ingestion ………… `backend/src/rag/ingest.ts` (`npm run rag:ingest`)
- retrieval ………… `backend/src/rag/retrieve.ts` (dense HNSW + lexical tsvector
  → RRF → cross-encoder rerank → token-budgeted context)
- public API ……… `backend/src/utils/pgvector_queries.ts`
- evaluation ……… `backend/eval/`

Kept only for reference. Safe to delete once nothing points here.
