// rag/loaders/types.ts
import path from 'path';

export interface RawChunk {
  source: string;          // 'clinic_policy' | 'medquad' | 'mtsamples' | ...
  docId: string;           // stable id of the source document
  chunkIndex: number;      // 0-based within the doc
  section: string;         // canonical section (drives the intent pre-filter)
  title: string | null;
  url: string | null;
  content: string;
}

export interface Loader {
  name: string;
  /** Produce fully-chunked records (no embeddings yet). */
  load(opts: { limit?: number }): Promise<RawChunk[]>;
}

// npm scripts run from backend/, the corpus lives at repo root.
export const KNOWLEDGE_DIR =
  process.env.RAG_KNOWLEDGE_DIR || path.resolve(process.cwd(), '../data/knowledge');

export const RAW_DIR = path.join(KNOWLEDGE_DIR, 'raw');
