// eval/ablations.ts — named retriever configs for A/B runs.
// Each is a partial override applied on top of the live ragConfig for one run.
import { ragConfig } from '../src/rag/config.js';

export type Overrides = Partial<typeof ragConfig>;

export const ABLATIONS: Record<string, Overrides> = {
  // the shipped default
  hybrid_rerank: {},

  // fusion only, no cross-encoder
  hybrid_rrf: { rerank: false },

  // single-retriever baselines (LIMIT 0 disables the other CTE branch)
  dense_only:  { kSparse: 0, rerank: false },
  sparse_only: { kDense: 0, rerank: false },

  // filtering behaviour
  no_section_filter: { sectionFilter: 'off' },
  hard_section_filter: { sectionFilter: 'hard' },

  // fan-out / budget sweeps (run one at a time)
  topn_3:  { topN: 3 },
  topn_8:  { topN: 8 },
  topn_12: { topN: 12 },

  ef_40:  { hnswEfSearch: 40 },
  ef_120: { hnswEfSearch: 120 },
};

export function applyAblation(name: string): Overrides {
  const ov = ABLATIONS[name];
  if (!ov) throw new Error(`unknown ablation "${name}". have: ${Object.keys(ABLATIONS).join(', ')}`);
  const prev: Overrides = {};
  for (const k of Object.keys(ov) as (keyof typeof ragConfig)[]) {
    (prev as any)[k] = ragConfig[k];
    (ragConfig as any)[k] = (ov as any)[k];
  }
  return prev; // pass back to restore
}

export function restore(prev: Overrides): void {
  for (const k of Object.keys(prev) as (keyof typeof ragConfig)[]) {
    (ragConfig as any)[k] = (prev as any)[k];
  }
}
