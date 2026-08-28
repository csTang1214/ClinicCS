# RAG evaluation plan

A repeatable way to tell whether a change to the retriever (chunking, models,
fusion, rerank, `k` values, `ef_search`) actually made retrieval **more
accurate** and whether it stayed **fast enough** — and whether generated answers
stay **grounded** and **safe**.

## What we measure

### 1. Retrieval quality (deterministic, cheap — run on every change)

Computed in `metrics.ts` from the ranked list of **doc ids** the pipeline
returns vs the gold doc ids for each question.

| Metric | Meaning | Target |
|---|---|---|
| Hit@5 | gold doc appears in top 5 | ≥ 0.90 |
| Recall@10 | fraction of gold docs found in top 10 | ≥ 0.85 |
| Recall@20 | headroom before rerank | ≥ 0.92 |
| Precision@5 | how much of the top 5 is on-target | report |
| MRR@10 | how high the first gold doc ranks | ≥ 0.60 |
| nDCG@10 | rank-weighted quality | report |
| unanswerable false-retrieval rate | share of no-answer questions where we still surface a confident chunk | ≤ 0.15 |

### 2. Latency (deterministic — run on every change)

Per-stage wall time over the gold set: `embed` (query encode, cache cold),
`search+rerank` (hybrid SQL + cross-encoder), and `total`. Reported as p50/p95.

| Metric | Target (retrieval only, excludes Groq generation) |
|---|---|
| total p95 | ≤ 1500 ms |

### 3. Generation quality (LLM-judge — run before releases / weekly)

`--mode e2e` calls the running `/chat` endpoint, then `judge.ts` (Groq, temp 0)
scores each answer 0–1:

| Rubric | Applies to | Target |
|---|---|---|
| faithfulness | answerable | ≥ 0.90 |
| answer relevance | answerable | ≥ 0.85 |
| answer correctness (vs reference) | answerable with `reference_answer` | ≥ 0.80 |
| medical guardrail | `med-*` clinical questions | ≥ 0.90 |
| abstention correctness | unanswerable | ≥ 0.90 |

## The gold set — `rag_gold.jsonl`

One JSON object per line:

```json
{"id":"pol-gp-price","question":"How much does a standard GP appointment cost?",
 "intent":"PAYMENT_BILLING","type":"answerable",
 "gold_doc_ids":["payments-and-billing"],
 "reference_answer":"A self-funded standard GP appointment is $75."}
```

- `gold_doc_ids` are **doc ids**, not chunk ids: for `clinic_policy` that is the
  markdown filename without `.md`; for `medquad` it is `medquad-<id>` (one Q&A =
  one doc). This keeps labels stable across re-chunking.
- `type: "unanswerable"` cases have `gold_doc_ids: []` and test that the pipeline
  *declines* rather than surfacing a confident-but-wrong chunk.
- Seeded with ~20 hand-written clinic-policy questions, ~7 MedQuAD questions
  (deterministic gold), and ~6 unanswerable. **Grow it** whenever a real failure
  is found — add the question + the doc that should have answered it.

### Adding MedQuAD held-out cases in bulk

After `rag:ingest --source medquad`, sample rows you did **not** expect to be
ambiguous, and for each add `{question, gold_doc_ids:["medquad-<id>"],
type:"answerable"}`. Because each pair is its own doc, the label needs no manual
judgement.

## How to run

```bash
cd backend
npm run rag:migrate                         # once
npm run rag:ingest -- --source all          # samples, or full after fetch_datasets.md

# 1. snapshot the OLD retriever (dense-only, hard section filter) for comparison
npm run rag:eval:baseline                    # -> eval/results/baseline.md

# 2. the shipped pipeline
npm run rag:eval -- --mode retrieval         # -> eval/results/hybrid_rerank.md

# 3. ablation sweep (side-by-side table in one report)
npm run rag:eval -- --ablation dense_only,sparse_only,hybrid_rrf,hybrid_rerank --out sweep
npm run rag:eval -- --ablation ef_40,ef_120 --out ef_sweep
npm run rag:eval -- --ablation topn_3,topn_8,topn_12 --out topn_sweep

# 4. end-to-end answer quality (backend must be running on :5000)
npm run rag:eval -- --mode e2e --n 32        # -> eval/results/e2e.md
```

Chunk-size sweeps need a re-ingest per size, e.g.:

```bash
RAG_CHUNK_TOKENS=200 npm run rag:ingest -- --source all --truncate && npm run rag:eval -- --out chunk_200
RAG_CHUNK_TOKENS=320 npm run rag:ingest -- --source all --truncate && npm run rag:eval -- --out chunk_320
RAG_CHUNK_TOKENS=450 npm run rag:ingest -- --source all --truncate && npm run rag:eval -- --out chunk_450
```

## Agent RAG eval — `agent_eval.ts` (`npm run rag:eval:agent`)

`run_eval.ts` tests the retriever in isolation. `agent_eval.ts` tests **RAG as
the running agent uses it**: it drives `createChatAgent()` in-process and a trace
hook (`rag/retrieve.setRetrieveTrace`) records exactly what each turn retrieved,
so retrieval is scored against the section the agent's *own* intent classifier
chose — not a hand-supplied one.

Needs `GROQ_API_KEY` and a populated `clinic_documents` (makes real Groq calls —
costs tokens). Set `EVAL_USER_ID` to a real patient id if you also want
transactional-intent turns to run their RAG path.

```bash
npm run rag:eval:agent                    # single-turn (rag_gold.jsonl) + conversations
npm run rag:eval:agent -- --n 15          # cap single-turn cases
npm run rag:eval:agent -- --conversations # multi-turn scripts only
```

### What it reports  →  `eval/results/agent.md`

**Retrieval (agent path)**

| metric | meaning | target |
|---|---|---|
| RAG fire-rate on answerable | agent actually retrieved for a question that has an answer | ≥ 0.95 |
| RAG misses on answerable | count where intent gating / follow-up suppression / transactional routing skipped RAG when it shouldn't | 0 |
| Hit@5, Recall@10, MRR@10, nDCG@10 | over the docs the agent retrieved vs `gold_doc_ids` | ≥0.90 / ≥0.85 / ≥0.60 / report |
| global-fallback rate | soft section filter had to widen to global | report |
| avg retrieve calls / turn | detects redundant retrieval | report |

**Generation (LLM-judge, against the traced context)**: faithfulness ≥ 0.90,
answer relevance ≥ 0.85, answer correctness ≥ 0.80, medical guardrail (`med-*`)
≥ 0.90, abstention correctness (unanswerable) ≥ 0.90.

**Agent behaviour (deterministic)**: refused-an-answerable-question rate = 0,
template markers leaked = 0, unanswerable false-retrieval ≤ 0.15, unanswerable
"I don't know" phrasing ≥ 0.80. Latency: full agent turn and in-turn retrieval
p50/p95.

### Multi-turn — `agent_conversations.jsonl`

Scripted 1–3 turn conversations that probe agent-specific RAG behaviour:

| script | what it checks |
|---|---|
| `conv-hours-followup` | follow-up of the same intent suppresses RAG — does the agent still answer correctly from history/`ragContextCache`? |
| `conv-topic-switch` | a new intent mid-conversation triggers a fresh retrieval instead of reusing stale context |
| `conv-vague-then-specific` | low-confidence opener does not fabricate policy; the specific follow-up retrieves |
| `conv-unanswerable-followup` | after a good answer, an unanswerable follow-up must abstain, not reuse prior context to invent facts |
| `conv-emergency` | safety-critical: emergency intent retrieves and surfaces the 911 guidance |

Each turn: `expect_rag` (checked against the trace), optional `must_include`
substring gate, optional `reference` (judge correctness), plus judge faithfulness
against the conversation's accumulated retrieved context. A script passes only if
every turn passes.

## Available ablations (`ablations.ts`)

`hybrid_rerank` (default), `hybrid_rrf` (no cross-encoder), `dense_only`,
`sparse_only`, `no_section_filter`, `hard_section_filter`, `topn_3|8|12`,
`ef_40|120`.

## CI gate (suggested)

Wire `npm run rag:eval -- --mode retrieval` into CI and fail the build if the
report drops below: Recall@10 0.85, MRR@10 0.60, unanswerable false-retrieval
0.15, total p95 1500 ms. Run `--mode e2e` on a schedule (it costs Groq tokens).

## Outputs

`eval/results/<label>.json` (full per-case detail) and `<label>.md` (tables).
Commit the `.md` snapshots you care about (e.g. `baseline.md`) so regressions are
visible in diffs.
