// eval/metrics.ts — pure retrieval-metric functions. No deps.
// All operate on an ordered list of retrieved doc ids vs a set of gold doc ids.

export function dedupePreserveOrder(ids: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) if (!seen.has(id)) { seen.add(id); out.push(id); }
  return out;
}

export function hitAtK(retrieved: string[], gold: Set<string>, k: number): number {
  return retrieved.slice(0, k).some(id => gold.has(id)) ? 1 : 0;
}

export function recallAtK(retrieved: string[], gold: Set<string>, k: number): number {
  if (gold.size === 0) return 0;
  const top = new Set(retrieved.slice(0, k));
  let found = 0;
  for (const g of gold) if (top.has(g)) found++;
  return found / gold.size;
}

export function precisionAtK(retrieved: string[], gold: Set<string>, k: number): number {
  if (k === 0) return 0;
  const top = retrieved.slice(0, k);
  return top.filter(id => gold.has(id)).length / k;
}

export function mrr(retrieved: string[], gold: Set<string>): number {
  for (let i = 0; i < retrieved.length; i++) if (gold.has(retrieved[i])) return 1 / (i + 1);
  return 0;
}

export function ndcgAtK(retrieved: string[], gold: Set<string>, k: number): number {
  let dcg = 0;
  for (let i = 0; i < Math.min(k, retrieved.length); i++) {
    if (gold.has(retrieved[i])) dcg += 1 / Math.log2(i + 2);
  }
  let idcg = 0;
  for (let i = 0; i < Math.min(k, gold.size); i++) idcg += 1 / Math.log2(i + 2);
  return idcg === 0 ? 0 : dcg / idcg;
}

export const mean = (xs: number[]): number => {
  const v = xs.filter(x => Number.isFinite(x));
  return v.length ? v.reduce((a, b) => a + b, 0) / v.length : 0;
};

export function percentile(xs: number[], p: number): number {
  if (!xs.length) return 0;
  const sorted = [...xs].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

export interface RetrievalScores {
  hit5: number; hit10: number;
  recall5: number; recall10: number; recall20: number;
  precision5: number;
  mrr10: number; ndcg10: number;
}

export function scoreOne(retrievedDocIds: string[], goldDocIds: string[]): RetrievalScores {
  const gold = new Set(goldDocIds);
  const r = dedupePreserveOrder(retrievedDocIds);
  const first10 = r.slice(0, 10);
  return {
    hit5: hitAtK(r, gold, 5),
    hit10: hitAtK(r, gold, 10),
    recall5: recallAtK(r, gold, 5),
    recall10: recallAtK(r, gold, 10),
    recall20: recallAtK(r, gold, 20),
    precision5: precisionAtK(r, gold, 5),
    mrr10: mrr(first10, gold),
    ndcg10: ndcgAtK(r, gold, 10),
  };
}

export function aggregate(scores: RetrievalScores[]): RetrievalScores {
  const k = (f: (s: RetrievalScores) => number) => mean(scores.map(f));
  return {
    hit5: k(s => s.hit5), hit10: k(s => s.hit10),
    recall5: k(s => s.recall5), recall10: k(s => s.recall10), recall20: k(s => s.recall20),
    precision5: k(s => s.precision5),
    mrr10: k(s => s.mrr10), ndcg10: k(s => s.ndcg10),
  };
}
