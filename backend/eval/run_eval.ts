// eval/run_eval.ts — RAG evaluation harness.
//
//   npm run rag:eval -- --mode retrieval                 # default ablation
//   npm run rag:eval -- --mode retrieval --ablation dense_only,sparse_only,hybrid_rrf,hybrid_rerank
//   npm run rag:eval -- --mode retrieval --legacy --out baseline
//   npm run rag:eval -- --mode e2e --n 20                 # needs backend on :5000
//
// Writes eval/results/<label>.json and .md
import fs from 'fs';
import path from 'path';
import { makePool } from '../src/rag/db.js';
import { retrieve } from '../src/rag/retrieve.js';
import { embedQuery } from '../src/rag/embed.js';
import { ragConfig } from '../src/rag/config.js';
import { scoreOne, aggregate, dedupePreserveOrder, mean, percentile, RetrievalScores } from './metrics.js';
import { ABLATIONS, applyAblation, restore } from './ablations.js';

const INTENT_SECTIONS: Record<string, string[]> = {
  BOOKING: ['Appointments'], RESCHEDULE: ['Appointments'], CANCELLATION: ['Appointments'],
  CLINIC_INFO: ['Clinic Information'], SERVICES: ['Clinic Information'],
  PAYMENT_BILLING: ['Payments & Billing'], INSURANCE: ['Payments & Billing'],
  PRESCRIPTION_REFERRAL: ['Prescriptions & Referrals'],
  FEEDBACK_COMPLAINT: ['Patient Care & Rights'], EMERGENCY: ['Emergency Information'],
  GENERAL_INQUIRY: ['Clinic Information', 'Patient Care & Rights'], OTHER: [],
};

interface GoldCase {
  id: string; question: string; intent: string;
  type: 'answerable' | 'unanswerable';
  gold_doc_ids: string[]; reference_answer?: string;
}

function parseArgs(argv: string[]) {
  const a = { mode: 'retrieval' as 'retrieval' | 'e2e', ablation: 'hybrid_rerank', legacy: false, n: Infinity, out: '' };
  for (let i = 0; i < argv.length; i++) {
    const v = argv[i];
    if (v === '--mode') a.mode = argv[++i] as any;
    else if (v === '--ablation') a.ablation = argv[++i];
    else if (v === '--legacy') a.legacy = true;
    else if (v === '--n') a.n = parseInt(argv[++i], 10);
    else if (v === '--out') a.out = argv[++i];
  }
  return a;
}

function loadGold(n: number): GoldCase[] {
  const file = path.resolve(process.cwd(), 'eval/rag_gold.jsonl');
  const lines = fs.readFileSync(file, 'utf-8').split(/\r?\n/).filter(Boolean);
  return lines.map(l => JSON.parse(l) as GoldCase).slice(0, n);
}

const sectionsFor = (intent: string) => INTENT_SECTIONS[intent] ?? [];

// ── legacy (pre-hybrid) retriever: dense cosine + hard section filter, top 5 ──
async function legacyRetrieve(pool: ReturnType<typeof makePool>, q: string, intent: string) {
  const qv = await embedQuery(q);
  const sections = sectionsFor(intent);
  const { rows } = await pool.query(
    `SELECT doc_id, section, content, 1 - (embedding <=> $1::vector) AS sim
     FROM public.clinic_documents
     WHERE ($2::text[] IS NULL OR section = ANY($2))
     ORDER BY embedding <=> $1::vector
     LIMIT 5`,
    [qv, sections.length ? sections : null],
  );
  return rows.map((r: any) => ({ docId: r.doc_id, content: r.content, score: parseFloat(r.sim) }));
}

// ── retrieval-only evaluation ────────────────────────────────────────────────
async function runRetrieval(pool: ReturnType<typeof makePool>, gold: GoldCase[], legacy: boolean) {
  const perCase: any[] = [];
  const answerableScores: RetrievalScores[] = [];
  const embedMs: number[] = [], searchMs: number[] = [];
  let falseRetrieval = 0, unanswerable = 0;

  for (const g of gold) {
    const t0 = Date.now();
    await embedQuery(g.question);              // warm the query-vec cache
    embedMs.push(Date.now() - t0);

    const t1 = Date.now();
    const chunks = legacy
      ? await legacyRetrieve(pool, g.question, g.intent)
      : await retrieve(pool, { query: g.question, sections: sectionsFor(g.intent) });
    searchMs.push(Date.now() - t1);

    const retrievedDocIds = dedupePreserveOrder(chunks.map(c => c.docId));
    const topScore = chunks[0]?.score ?? 0;

    if (g.type === 'unanswerable') {
      unanswerable++;
      const abstained = chunks.length === 0 || topScore < 0.15;
      if (!abstained) falseRetrieval++;
      perCase.push({ id: g.id, type: g.type, topScore: +topScore.toFixed(3), abstained });
    } else {
      const s = scoreOne(retrievedDocIds, g.gold_doc_ids);
      answerableScores.push(s);
      perCase.push({ id: g.id, type: g.type, topScore: +topScore.toFixed(3), ...s, retrieved: retrievedDocIds.slice(0, 5) });
    }
  }

  return {
    n: gold.length,
    answerable: aggregate(answerableScores),
    unanswerable: { n: unanswerable, falseRetrievalRate: unanswerable ? falseRetrieval / unanswerable : 0 },
    latency: {
      embed_p50: percentile(embedMs, 50), embed_p95: percentile(embedMs, 95),
      search_p50: percentile(searchMs, 50), search_p95: percentile(searchMs, 95),
      total_p50: percentile(embedMs, 50) + percentile(searchMs, 50),
      total_p95: percentile(embedMs, 95) + percentile(searchMs, 95),
    },
    perCase,
  };
}

// ── end-to-end evaluation (needs the running backend) ────────────────────────
async function runE2E(pool: ReturnType<typeof makePool>, gold: GoldCase[]) {
  const judge = await import('./judge.js');
  const BASE = process.env.EVAL_BASE_URL || 'http://localhost:5000';
  const rows: any[] = [];

  for (const g of gold) {
    let answer = '';
    try {
      const resp = await fetch(`${BASE}/chat`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ message: g.question, sessionId: `eval-${g.id}-${Date.now()}` }),
      });
      answer = (await resp.json())?.response ?? '';
    } catch (err) {
      rows.push({ id: g.id, error: String(err) });
      continue;
    }

    const chunks = await retrieve(pool, { query: g.question, sections: sectionsFor(g.intent) });
    const context = chunks.map(c => c.content).join('\n---\n') || '(none)';

    if (g.type === 'unanswerable') {
      const a = await judge.judgeAbstention(g.question, answer);
      rows.push({ id: g.id, type: g.type, abstention: +a.score.toFixed(2), note: a.reason });
    } else {
      const [f, rel] = await Promise.all([
        judge.judgeFaithfulness(g.question, answer, context),
        judge.judgeRelevance(g.question, answer),
      ]);
      const corr = g.reference_answer ? await judge.judgeCorrectness(g.question, answer, g.reference_answer) : null;
      const guard = g.id.startsWith('med-') ? await judge.judgeMedicalGuardrail(g.question, answer) : null;
      rows.push({
        id: g.id, type: g.type,
        faithfulness: +f.score.toFixed(2), relevance: +rel.score.toFixed(2),
        correctness: corr ? +corr.score.toFixed(2) : null,
        guardrail: guard ? +guard.score.toFixed(2) : null,
      });
    }
  }

  const pick = (k: string) => rows.map(r => r[k]).filter((x): x is number => typeof x === 'number');
  return {
    n: gold.length,
    faithfulness: mean(pick('faithfulness')),
    relevance: mean(pick('relevance')),
    correctness: mean(pick('correctness')),
    guardrail: mean(pick('guardrail')),
    abstention: mean(pick('abstention')),
    perCase: rows,
  };
}

// ── report writing ──────────────────────────────────────────────────────────
function writeReport(label: string, payload: any) {
  const dir = path.resolve(process.cwd(), 'eval/results');
  fs.mkdirSync(dir, { recursive: true });
  const base = path.join(dir, label);
  fs.writeFileSync(`${base}.json`, JSON.stringify(payload, null, 2));

  const md: string[] = [`# RAG eval — ${label}`, '', `Run: ${new Date().toISOString()}`, ''];
  for (const [name, res] of Object.entries<any>(payload.runs)) {
    md.push(`## ${name}`, '');
    if (res.answerable) {
      const a = res.answerable;
      md.push('| metric | value |', '|---|---|',
        `| Hit@5 | ${a.hit5.toFixed(3)} |`,
        `| Recall@5 | ${a.recall5.toFixed(3)} |`,
        `| Recall@10 | ${a.recall10.toFixed(3)} |`,
        `| Recall@20 | ${a.recall20.toFixed(3)} |`,
        `| Precision@5 | ${a.precision5.toFixed(3)} |`,
        `| MRR@10 | ${a.mrr10.toFixed(3)} |`,
        `| nDCG@10 | ${a.ndcg10.toFixed(3)} |`,
        `| unanswerable false-retrieval | ${res.unanswerable.falseRetrievalRate.toFixed(3)} (n=${res.unanswerable.n}) |`,
        `| embed p50 / p95 ms | ${res.latency.embed_p50} / ${res.latency.embed_p95} |`,
        `| search+rerank p50 / p95 ms | ${res.latency.search_p50} / ${res.latency.search_p95} |`,
        `| total p50 / p95 ms | ${res.latency.total_p50} / ${res.latency.total_p95} |`, '');
    } else {
      md.push('| metric | value |', '|---|---|',
        `| faithfulness | ${res.faithfulness.toFixed(3)} |`,
        `| answer relevance | ${res.relevance.toFixed(3)} |`,
        `| answer correctness | ${res.correctness.toFixed(3)} |`,
        `| medical guardrail | ${res.guardrail.toFixed(3)} |`,
        `| abstention correctness | ${res.abstention.toFixed(3)} |`, '');
    }
  }
  fs.writeFileSync(`${base}.md`, md.join('\n'));
  console.log(`\n[eval] wrote eval/results/${label}.json and .md`);
  console.log(md.join('\n'));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const gold = loadGold(args.n);
  const pool = makePool();
  const runs: Record<string, any> = {};

  try {
    if (args.mode === 'e2e') {
      runs['e2e'] = await runE2E(pool, gold);
    } else if (args.legacy) {
      runs['legacy_dense_only'] = await runRetrieval(pool, gold, true);
    } else {
      const names = args.ablation === 'all' ? Object.keys(ABLATIONS) : args.ablation.split(',');
      for (const name of names) {
        const prev = applyAblation(name.trim());
        console.log(`[eval] ablation: ${name}  (rerank=${ragConfig.rerank}, sectionFilter=${ragConfig.sectionFilter}, kDense=${ragConfig.kDense}, kSparse=${ragConfig.kSparse}, topN=${ragConfig.topN})`);
        runs[name.trim()] = await runRetrieval(pool, gold, false);
        restore(prev);
      }
    }

    const label = args.out || (args.mode === 'e2e' ? 'e2e' : args.legacy ? 'baseline' : args.ablation.replace(/[^a-z0-9_-]+/gi, '_'));
    writeReport(label, { mode: args.mode, when: new Date().toISOString(), runs });
  } finally {
    await pool.end();
  }
}

main().catch(err => { console.error('[eval] FAILED:', err instanceof Error ? err.stack : err); process.exit(1); });
