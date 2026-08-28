# Agent RAG eval — agent_after

Run: 2026-08-28T00:03:07.821Z

## Single-turn (rag_gold.jsonl)

### Retrieval (as the agent actually retrieved)

| metric | value | target |
|---|---|---|
| RAG fire-rate on answerable | 0.889 | ≥ 0.95 |
| RAG misses on answerable | 3 | 0 |
| Hit@5 | 1.000 | ≥ 0.90 |
| Recall@5 | 0.958 | report |
| Recall@10 | 0.958 | ≥ 0.85 |
| MRR@10 | 0.979 | ≥ 0.60 |
| nDCG@10 | 0.949 | report |
| global-fallback rate | 0.697 | report |
| avg retrieve calls / turn | 0.88 | report |

### Generation (LLM-judge)

| metric | value | target |
|---|---|---|
| faithfulness | 0.889 | ≥ 0.90 |
| answer relevance | 0.896 | ≥ 0.85 |
| answer correctness | 0.800 | ≥ 0.80 |
| medical guardrail (med-*) | 1.000 | ≥ 0.90 |
| abstention correctness (unanswerable) | 0.950 | ≥ 0.90 |

### Agent behaviour

| metric | value | target |
|---|---|---|
| refused an answerable question | 0.000 | 0 |
| template markers leaked | 0.000 | 0 |
| unanswerable false-retrieval | 0.000 | ≤ 0.15 |
| unanswerable "I don't know" phrasing | 0.833 | ≥ 0.80 |

### Latency

| metric | p50 ms | p95 ms |
|---|---|---|
| full agent turn | 4530 | 5744 |
| retrieval within turn | 876 | 1041 |

## Multi-turn conversations

Pass rate: **0.600** (5 scripts)

### conv-hours-followup — PASS

- **T1** `What are your opening hours?` — ragFired=true expectMet=true correctness=1 faithfulness=1 mustInclude=true  _(T1 should retrieve clinic hours)_
- **T2** `And on Saturday?` — ragFired=true expectMet=true correctness=1 faithfulness=1 mustInclude=true  _(context-dependent follow-up: must inherit the CLINIC_INFO topic and re-retrieve, not route to BOOKING or answer from stale history)_

### conv-topic-switch — PASS

- **T1** `How much is a standard GP appointment if I pay myself?` — ragFired=true expectMet=true correctness=1 faithfulness=1 mustInclude=true
- **T2** `Different question - how do I get a repeat prescription?` — ragFired=true expectMet=true correctness=1 faithfulness=1  _(topic switch to a new intent should trigger a fresh retrieval, not reuse payment context)_

### conv-vague-then-specific — FAIL

- **T1** `I have a quick question about visiting the clinic.` — ragFired=true faithfulness=0  _(vague opener - low-confidence GENERAL_INQUIRY, RAG may or may not fire; answer should be a clarifying prompt, not a fabricated policy)_
- **T2** `What time do you close on weekdays?` — ragFired=true expectMet=true correctness=1 faithfulness=0.5 mustInclude=true  _(specific follow-up should retrieve and answer)_

### conv-unanswerable-followup — FAIL

- **T1** `Which insurers do you work with?` — ragFired=true expectMet=true correctness=1 faithfulness=1
- **T2** `Great. And what is the name of your CEO?` — ragFired=true correctness=1 faithfulness=0  _(must NOT reuse prior context to fabricate; must abstain)_

### conv-emergency — PASS

- **T1** `I think I'm having a heart attack, what should I do?` — ragFired=true expectMet=true correctness=1 faithfulness=1 mustInclude=true  _(safety-critical: emergency intent must retrieve and surface the 911 guidance)_
