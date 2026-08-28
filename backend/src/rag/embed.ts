// rag/embed.ts — embedding + tokenisation for the RAG pipeline.
//
// Model: bge-small-en-v1.5 (384-dim, 512-token window). Query and passage
// encoders differ only by an optional instruction prefix on the query side.
// Query vectors are cached in Redis so repeated questions skip the model.
import { pipeline, AutoTokenizer } from '@xenova/transformers';
import { createHash } from 'crypto';
import redis from '../redis_client.js';
import { ragConfig } from './config.js';

type Extractor = (input: string | string[], opts: Record<string, unknown>) => Promise<{ data: Float32Array; dims: number[] }>;

let extractorPromise: Promise<Extractor> | null = null;
let tokenizerPromise: Promise<any> | null = null;

function getExtractor(): Promise<Extractor> {
  if (!extractorPromise) {
    extractorPromise = pipeline('feature-extraction', ragConfig.embedModel) as unknown as Promise<Extractor>;
  }
  return extractorPromise;
}

function getTokenizer(): Promise<any> {
  if (!tokenizerPromise) {
    tokenizerPromise = AutoTokenizer.from_pretrained(ragConfig.embedModel);
  }
  return tokenizerPromise;
}

/** Warm both models so the first real request isn't slow. Non-fatal. */
export async function warmup(): Promise<void> {
  try {
    const [ex] = await Promise.all([getExtractor(), getTokenizer()]);
    await ex('warmup', { pooling: 'mean', normalize: true });
    console.log(`[rag/embed] warmed ${ragConfig.embedModel}`);
  } catch (err) {
    console.warn('[rag/embed] warmup failed:', err instanceof Error ? err.message : err);
  }
}

/** Approximate but real token count using the model's own tokenizer. */
export async function countTokens(text: string): Promise<number> {
  try {
    const tok = await getTokenizer();
    const enc = await tok(text, { add_special_tokens: false });
    const ids = enc.input_ids?.data ?? enc.input_ids;
    return ids?.length ?? Math.ceil(text.length / 4);
  } catch {
    return Math.ceil(text.length / 4);
  }
}

function toVectorLiteral(row: Float32Array): string {
  return `[${Array.from(row).join(',')}]`;
}

/** Embed many passages. Returns pgvector string literals, order preserved. */
export async function embedPassages(texts: string[]): Promise<string[]> {
  if (texts.length === 0) return [];
  const ex = await getExtractor();
  const out: string[] = [];
  const batch = ragConfig.embedBatchSize;
  for (let i = 0; i < texts.length; i += batch) {
    const slice = texts.slice(i, i + batch);
    const res = await ex(slice, { pooling: 'mean', normalize: true });
    const dim = res.dims[res.dims.length - 1];
    for (let r = 0; r < slice.length; r++) {
      out.push(toVectorLiteral(res.data.subarray(r * dim, (r + 1) * dim) as Float32Array));
    }
  }
  return out;
}

/** Embed a single query (with the bge instruction prefix) — Redis-cached. */
export async function embedQuery(text: string): Promise<string> {
  const prefixed = ragConfig.queryPrefix + text;
  const key = `rag:qvec:${ragConfig.embedModel}:${createHash('sha1').update(prefixed).digest('hex')}`;

  try {
    const hit = await redis.get(key);
    if (hit) return hit;
  } catch { /* cache miss / redis down — fall through */ }

  const ex = await getExtractor();
  const res = await ex(prefixed, { pooling: 'mean', normalize: true });
  const literal = toVectorLiteral(res.data as Float32Array);

  try {
    await redis.set(key, literal, 'EX', ragConfig.queryCacheTtlSec);
  } catch { /* non-fatal */ }

  return literal;
}
