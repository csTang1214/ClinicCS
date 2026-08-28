// rag/rerank.ts — cross-encoder reranking of hybrid candidates.
//
// Model: ms-marco-MiniLM-L-6-v2 (single relevance logit per [query, passage]).
// Runs in-process via @xenova/transformers. Disabled with RAG_RERANK=false; any
// failure degrades gracefully to the input order.
import { AutoTokenizer, AutoModelForSequenceClassification } from '@xenova/transformers';
import { ragConfig } from './config.js';

export interface Rerankable { id: string; content: string }
export interface Reranked<T> { item: T; score: number }

let tokenizerPromise: Promise<any> | null = null;
let modelPromise: Promise<any> | null = null;

function load() {
  if (!tokenizerPromise) tokenizerPromise = AutoTokenizer.from_pretrained(ragConfig.rerankerModel);
  if (!modelPromise) modelPromise = AutoModelForSequenceClassification.from_pretrained(ragConfig.rerankerModel, { quantized: true });
  return Promise.all([tokenizerPromise, modelPromise]) as Promise<[any, any]>;
}

export async function warmup(): Promise<void> {
  if (!ragConfig.rerank) return;
  try {
    const [tok, model] = await load();
    const enc = await tok('warm', { text_pair: 'warm up', padding: true, truncation: true });
    await model(enc);
    console.log(`[rag/rerank] warmed ${ragConfig.rerankerModel}`);
  } catch (err) {
    console.warn('[rag/rerank] warmup failed — will fall back to RRF order:', err instanceof Error ? err.message : err);
  }
}

const BATCH = 16;

/** Score every candidate against the query; return top `topN` by score desc. */
export async function rerank<T extends Rerankable>(
  query: string,
  candidates: T[],
  topN: number,
): Promise<Reranked<T>[]> {
  if (!ragConfig.rerank || candidates.length <= 1) {
    return candidates.slice(0, topN).map((item, i) => ({ item, score: candidates.length - i }));
  }
  try {
    const [tok, model] = await load();
    const scored: Reranked<T>[] = [];
    for (let i = 0; i < candidates.length; i += BATCH) {
      const slice = candidates.slice(i, i + BATCH);
      const enc = await tok(
        slice.map(() => query),
        { text_pair: slice.map(c => c.content), padding: true, truncation: true },
      );
      const { logits } = await model(enc);
      const data = logits.data as Float32Array;
      const stride = logits.dims[logits.dims.length - 1]; // 1 for this model
      slice.forEach((item, j) => scored.push({ item, score: data[j * stride] }));
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.slice(0, topN);
  } catch (err) {
    console.warn('[rag/rerank] scoring failed — RRF order:', err instanceof Error ? err.message : err);
    return candidates.slice(0, topN).map((item, i) => ({ item, score: candidates.length - i }));
  }
}

export const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));
