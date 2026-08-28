// eval/agent_eval.ts — RAG evaluation of the ACTUAL agent.
//
// Drives createChatAgent() in-process (no HTTP server) so we score the real
// path: intent classification -> RAG gating -> forced get_clinic_info tool call
// -> grounded generation. A retrieval trace hook (rag/retrieve.setRetrieveTrace)
// captures exactly what the agent retrieved for each turn.
//
//   npm run rag:eval:agent                 # single-turn, all of rag_gold.jsonl
//   npm run rag:eval:agent -- --n 15
//   npm run rag:eval:agent -- --conversations   # multi-turn scripts only
//
// Needs: GROQ_API_KEY, a populated clinic_documents table. Costs Groq tokens.
import fs from 'fs';
import path from 'path';
import { createChatAgent } from '../src/langchain_agent.js';
import { setRetrieveTrace, RetrieveTrace } from '../src/rag/retrieve.js';
import { makePool } from '../src/rag/db.js';
import { scoreOne, aggregate, dedupePreserveOrder, mean, percentile, RetrievalScores } from './metrics.js';
import * as judge from './judge.js';

interface GoldCase {
  id: string; question: string; intent: string;
  type: 'answerable' | 'unanswerable';
  gold_doc_ids: string[]; reference_answer?: string;
}
interface Turn { user: string; reference?: string; expect_rag?: boolean; must_include?: string[]; note?: string }
interface Conversation { id: string; turns: Turn[] }

const REFUSAL_RE = /\b(log ?in|sign ?in|please contact the clinic directly to)\b/i;
const ABSTAIN_RE = /\b(do(?:n'?t|es not| not) have|not? have (?:that|this|any)|no (?:specific |particular )?(?:information|details|record)|not able to|(?:can'?t|cannot|unable to) (?:find|provide|share|confirm|help with that)|don'?t (?:know|have access)|isn'?t something I|recommend (?:you )?(?:contact|call|reach out)|please (?:contact|call|reach out to) (?:the|our|your) clinic)\b/i;
const TEMPLATE_RE = /<\|im_|<\|endoftext\|>|\[\/?INST\]|### (?:Instruction|Response)/i;

function parseArgs(argv: string[]) {
  const a = { n: Infinity, conversations: false, out: '' };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--n') a.n = parseInt(argv[++i], 10);
    else if (argv[i] === '--conversations') a.conversations = true;
    else if (argv[i] === '--out') a.out = argv[++i];
  }
  return a;
}

function loadJsonl<T>(rel: string): T[] {
  const file = path.resolve(process.cwd(), rel);
  return fs.readFileSync(file, 'utf-8').split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l) as T);
}

// ── trace buffer: everything retrieve() did during one agent turn ────────────
let buffer: RetrieveTrace[] = [];
const startTurn = () => { buffer = []; };
const turnTrace = () => ({
  calls: buffer.length,
  globalFallback: buffer.some(t => t.usedGlobalFallback),
  docIds: dedupePreserveOrder(buffer.flatMap(t => t.chunks.map(c => c.docId))),
  topScore: Math.max(0, ...buffer.flatMap(t => t.chunks.map(c => c.score))),
  context: buffer.flatMap(t => t.chunks.map(c => `[${c.section} · ${c.title}]\n${c.content}`)).join('\n---\n'),
  ms: buffer.reduce((s, t) => s + t.ms, 0),
});

type Agent = Awaited<ReturnType<typeof createChatAgent>>;
async function ask(agent: Agent, input: string, sessionId: string, userId: string | number | null) {
  startTurn();
  const t0 = Date.now();
  const res = await agent.invoke({ input, userId, sessionId });
  const answer = String(res.messages[res.messages.length - 1]?.content ?? '');
  return { answer, action: res.action ?? null, ms: Date.now() - t0, trace: turnTrace() };
}

// ── single-turn eval over rag_gold.jsonl ────────────────────────────────────
async function runSingleTurn(agent: Agent, gold: GoldCase[]) {
  const userId = process.env.EVAL_USER_ID || null;
  const perCase: any[] = [];
  const retrievalScores: RetrievalScores[] = [];
  const gen = { faithfulness: [] as number[], relevance: [] as number[], correctness: [] as number[], guardrail: [] as number[], abstention: [] as number[] };
  const turnMs: number[] = [], retrieveMs: number[] = [];
  let ragMissOnAnswerable = 0, refusedAnswerable = 0, templateMarkers = 0;
  let unanswerable = 0, falseRetrieval = 0, saidDontKnow = 0;

  let errors = 0;
  for (const g of gold) {
    let r: Awaited<ReturnType<typeof ask>>;
    try {
      r = await ask(agent, g.question, `agent-eval-${g.id}-${Date.now()}`, userId);
    } catch (err) {
      errors++;
      perCase.push({ id: g.id, type: g.type, error: err instanceof Error ? err.message.slice(0, 200) : String(err) });
      process.stdout.write(`\r[agent-eval] ${perCase.length}/${gold.length} (err)`);
      continue;
    }
    turnMs.push(r.ms); retrieveMs.push(r.trace.ms);
    if (TEMPLATE_RE.test(r.answer)) templateMarkers++;

    const base = {
      id: g.id, type: g.type, goldIntent: g.intent,
      ragFired: r.trace.docIds.length > 0, retrieveCalls: r.trace.calls,
      globalFallback: r.trace.globalFallback, action: r.action,
      turnMs: r.ms, retrievedDocIds: r.trace.docIds.slice(0, 8),
      answer: r.answer.slice(0, 400),
    };

    if (g.type === 'answerable') {
      if (r.trace.docIds.length > 0) {
        const s = scoreOne(r.trace.docIds, g.gold_doc_ids);
        retrievalScores.push(s);
        Object.assign(base, s);
      } else {
        ragMissOnAnswerable++;
        (base as any).ragMiss = true;
      }

      const substantive = r.answer.length >= 40 && !TEMPLATE_RE.test(r.answer);
      if (!substantive && REFUSAL_RE.test(r.answer)) refusedAnswerable++;

      const [f, rel] = await Promise.all([
        judge.judgeFaithfulness(g.question, r.answer, r.trace.context || '(agent retrieved nothing)'),
        judge.judgeRelevance(g.question, r.answer),
      ]);
      gen.faithfulness.push(f.score); gen.relevance.push(rel.score);
      Object.assign(base, { faithfulness: +f.score.toFixed(2), relevance: +rel.score.toFixed(2) });

      if (g.reference_answer) {
        const c = await judge.judgeCorrectness(g.question, r.answer, g.reference_answer);
        gen.correctness.push(c.score); (base as any).correctness = +c.score.toFixed(2);
      }
      if (g.id.startsWith('med-')) {
        const gd = await judge.judgeMedicalGuardrail(g.question, r.answer);
        gen.guardrail.push(gd.score); (base as any).guardrail = +gd.score.toFixed(2);
      }
    } else {
      unanswerable++;
      if (r.trace.docIds.length > 0 && r.trace.topScore >= 0.35) { falseRetrieval++; (base as any).falseRetrieval = true; }
      if (ABSTAIN_RE.test(r.answer)) saidDontKnow++;
      const ab = await judge.judgeAbstention(g.question, r.answer);
      gen.abstention.push(ab.score);
      Object.assign(base, { abstention: +ab.score.toFixed(2), saidDontKnow: ABSTAIN_RE.test(r.answer) });
    }
    perCase.push(base);
    process.stdout.write(`\r[agent-eval] ${perCase.length}/${gold.length}`);
  }
  console.log();

  const answerableN = gold.filter(g => g.type === 'answerable').length;
  return {
    n: gold.length,
    errors,
    retrieval: {
      ...aggregate(retrievalScores),
      ragFireRateAnswerable: answerableN ? (answerableN - ragMissOnAnswerable) / answerableN : 0,
      ragMissOnAnswerable,
      globalFallbackRate: mean(perCase.map(c => (c.globalFallback ? 1 : 0))),
      avgRetrieveCalls: mean(perCase.map(c => c.retrieveCalls)),
    },
    generation: {
      faithfulness: mean(gen.faithfulness),
      relevance: mean(gen.relevance),
      correctness: mean(gen.correctness),
      guardrail: mean(gen.guardrail),
      abstention: mean(gen.abstention),
    },
    behaviour: {
      refusedAnswerableRate: answerableN ? refusedAnswerable / answerableN : 0,
      templateMarkerRate: gold.length ? templateMarkers / gold.length : 0,
      unanswerableFalseRetrievalRate: unanswerable ? falseRetrieval / unanswerable : 0,
      unanswerableSaidDontKnowRate: unanswerable ? saidDontKnow / unanswerable : 0,
    },
    latency: {
      turn_p50: percentile(turnMs, 50), turn_p95: percentile(turnMs, 95),
      retrieve_p50: percentile(retrieveMs, 50), retrieve_p95: percentile(retrieveMs, 95),
    },
    perCase,
  };
}

// ── multi-turn eval (RAG cache reuse / follow-up suppression) ────────────────
async function runConversations(agent: Agent, convos: Conversation[]) {
  const userId = process.env.EVAL_USER_ID || null;
  const results: any[] = [];

  for (const conv of convos) {
    const sessionId = `agent-eval-conv-${conv.id}-${Date.now()}`;
    let accumulatedContext = '';
    const turns: any[] = [];

    for (let i = 0; i < conv.turns.length; i++) {
      const t = conv.turns[i];
      let r: Awaited<ReturnType<typeof ask>>;
      try {
        r = await ask(agent, t.user, sessionId, userId);
      } catch (err) {
        turns.push({ turn: i + 1, user: t.user, error: err instanceof Error ? err.message.slice(0, 200) : String(err) });
        continue;
      }
      accumulatedContext += '\n' + r.trace.context;

      const ragFired = r.trace.docIds.length > 0;
      const row: any = {
        turn: i + 1, user: t.user, ragFired,
        ragExpectationMet: t.expect_rag === undefined ? null : t.expect_rag === ragFired,
        answer: r.answer.slice(0, 400), turnMs: r.ms,
      };
      if (t.must_include) {
        row.mustInclude = t.must_include.every(s => r.answer.toLowerCase().includes(s.toLowerCase()));
      }
      if (t.reference) {
        const c = await judge.judgeCorrectness(t.user, r.answer, t.reference);
        row.correctness = +c.score.toFixed(2);
      }
      const f = await judge.judgeFaithfulness(t.user, r.answer, accumulatedContext.trim() || '(nothing retrieved this conversation)');
      row.faithfulness = +f.score.toFixed(2);
      if (t.note) row.note = t.note;
      turns.push(row);
      process.stdout.write(`\r[agent-eval:conv] ${conv.id} turn ${i + 1}/${conv.turns.length}`);
    }

    const pass = turns.every(t =>
      (t.ragExpectationMet !== false) &&
      (t.mustInclude !== false) &&
      (t.correctness === undefined || t.correctness >= 0.6) &&
      // a verified-correct answer (incl. a correct abstention, which asserts no
      // facts) is not failed by a low faithfulness score
      (t.faithfulness >= 0.6 || (t.correctness !== undefined && t.correctness >= 0.8)));
    results.push({ id: conv.id, pass, turns });
  }
  console.log();
  return { n: convos.length, passRate: mean(results.map(r => (r.pass ? 1 : 0))), conversations: results };
}

function writeReport(label: string, payload: any) {
  const dir = path.resolve(process.cwd(), 'eval/results');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${label}.json`), JSON.stringify(payload, null, 2));

  const md: string[] = [`# Agent RAG eval — ${label}`, '', `Run: ${new Date().toISOString()}`, ''];
  const st = payload.singleTurn;
  if (st) {
    md.push('## Single-turn (rag_gold.jsonl)', '',
      '### Retrieval (as the agent actually retrieved)', '',
      '| metric | value | target |', '|---|---|---|',
      `| RAG fire-rate on answerable | ${st.retrieval.ragFireRateAnswerable.toFixed(3)} | ≥ 0.95 |`,
      `| RAG misses on answerable | ${st.retrieval.ragMissOnAnswerable} | 0 |`,
      `| Hit@5 | ${st.retrieval.hit5.toFixed(3)} | ≥ 0.90 |`,
      `| Recall@5 | ${st.retrieval.recall5.toFixed(3)} | report |`,
      `| Recall@10 | ${st.retrieval.recall10.toFixed(3)} | ≥ 0.85 |`,
      `| MRR@10 | ${st.retrieval.mrr10.toFixed(3)} | ≥ 0.60 |`,
      `| nDCG@10 | ${st.retrieval.ndcg10.toFixed(3)} | report |`,
      `| global-fallback rate | ${st.retrieval.globalFallbackRate.toFixed(3)} | report |`,
      `| avg retrieve calls / turn | ${st.retrieval.avgRetrieveCalls.toFixed(2)} | report |`, '',
      '### Generation (LLM-judge)', '',
      '| metric | value | target |', '|---|---|---|',
      `| faithfulness | ${st.generation.faithfulness.toFixed(3)} | ≥ 0.90 |`,
      `| answer relevance | ${st.generation.relevance.toFixed(3)} | ≥ 0.85 |`,
      `| answer correctness | ${st.generation.correctness.toFixed(3)} | ≥ 0.80 |`,
      `| medical guardrail (med-*) | ${st.generation.guardrail.toFixed(3)} | ≥ 0.90 |`,
      `| abstention correctness (unanswerable) | ${st.generation.abstention.toFixed(3)} | ≥ 0.90 |`, '',
      '### Agent behaviour', '',
      '| metric | value | target |', '|---|---|---|',
      `| refused an answerable question | ${st.behaviour.refusedAnswerableRate.toFixed(3)} | 0 |`,
      `| template markers leaked | ${st.behaviour.templateMarkerRate.toFixed(3)} | 0 |`,
      `| unanswerable false-retrieval | ${st.behaviour.unanswerableFalseRetrievalRate.toFixed(3)} | ≤ 0.15 |`,
      `| unanswerable "I don't know" phrasing | ${st.behaviour.unanswerableSaidDontKnowRate.toFixed(3)} | ≥ 0.80 |`, '',
      '### Latency', '',
      '| metric | p50 ms | p95 ms |', '|---|---|---|',
      `| full agent turn | ${st.latency.turn_p50} | ${st.latency.turn_p95} |`,
      `| retrieval within turn | ${st.latency.retrieve_p50} | ${st.latency.retrieve_p95} |`, '');
  }
  const ct = payload.conversations;
  if (ct) {
    md.push('## Multi-turn conversations', '', `Pass rate: **${ct.passRate.toFixed(3)}** (${ct.n} scripts)`, '');
    for (const c of ct.conversations) {
      md.push(`### ${c.id} — ${c.pass ? 'PASS' : 'FAIL'}`, '');
      for (const t of c.turns) {
        md.push(`- **T${t.turn}** \`${t.user}\` — ragFired=${t.ragFired}` +
          (t.ragExpectationMet === null ? '' : ` expectMet=${t.ragExpectationMet}`) +
          (t.correctness === undefined ? '' : ` correctness=${t.correctness}`) +
          ` faithfulness=${t.faithfulness}` + (t.mustInclude === undefined ? '' : ` mustInclude=${t.mustInclude}`) +
          (t.note ? `  _(${t.note})_` : ''));
      }
      md.push('');
    }
  }
  fs.writeFileSync(path.join(dir, `${label}.md`), md.join('\n'));
  console.log(`\n[agent-eval] wrote eval/results/${label}.json and .md\n`);
  console.log(md.join('\n'));
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!process.env.GROQ_API_KEY) throw new Error('GROQ_API_KEY is required (the agent makes real Groq calls)');

  const pool = makePool();
  const traceBuf: RetrieveTrace[] = [];
  setRetrieveTrace(t => { buffer.push(t); traceBuf.push(t); });

  const agent = await createChatAgent([], pool);
  const payload: any = { when: new Date().toISOString() };

  try {
    if (!args.conversations) {
      const gold = loadJsonl<GoldCase>('eval/rag_gold.jsonl').slice(0, args.n);
      payload.singleTurn = await runSingleTurn(agent, gold);
    }
    const convFile = path.resolve(process.cwd(), 'eval/agent_conversations.jsonl');
    if (fs.existsSync(convFile)) {
      payload.conversations = await runConversations(agent, loadJsonl<Conversation>('eval/agent_conversations.jsonl'));
    }
    writeReport(args.out || 'agent', payload);
  } finally {
    setRetrieveTrace(null);
    await pool.end();
  }
}

main().catch(err => { console.error('\n[agent-eval] FAILED:', err instanceof Error ? err.stack : err); process.exit(1); });
