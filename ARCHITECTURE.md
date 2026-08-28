# ClinicCS — Architecture, Systems & Design

AI-powered clinic customer-service platform. Patients chat with an LLM agent to
book / reschedule / cancel appointments and to ask about clinic policy, hours,
services, billing, prescriptions and emergencies — the latter grounded in clinic
documents via retrieval-augmented generation.

- **frontend/** — React 19 + TypeScript + Vite SPA (Vercel)
- **backend/** — Express + TypeScript API, conversational agent, Groq-hosted
  LLMs, Postgres + pgvector, Redis (Render)
- **chatbot/** — local fine-tuning / Ollama experiments, *not* used in production
- **chroma/** — deprecated early RAG experiment (see `chroma/DEPRECATED.md`)

---

## 1. High-level architecture

```mermaid
flowchart TB
  U[Patient browser] -->|HTTPS| FE[React SPA<br/>Vercel]
  FE -->|"/chat, /login, /appointments …<br/>cookie: httpOnly JWT"| BE[Express API<br/>Render]

  subgraph Backend
    BE --> AG[Conversational agent<br/>langchain_agent.ts]
    AG --> IC[Intent classifier]
    AG --> TX[Transactional flow<br/>booking / reschedule / cancel]
    AG --> RAG[RAG subsystem<br/>src/rag/*]
  end

  IC -->|chat completions| GROQ[(Groq API<br/>llama-3.3-70b / llama-3.1-8b)]
  AG -->|chat completions| GROQ
  TX --> PG[(Postgres + pgvector<br/>patients / doctors / appointments)]
  RAG --> PG2[(Postgres + pgvector<br/>clinic_documents)]
  RAG --> EMB[Local models<br/>bge-small-en-v1.5<br/>ms-marco-MiniLM cross-encoder]
  AG --> RDS[(Redis<br/>session state, 2h TTL)]
```

Everything the agent needs to *answer* comes from Postgres (structured data +
the vector/lexical knowledge base) and Groq (generation). Local Transformers.js
models handle embedding and reranking in-process — no external vector DB.

---

## 2. Request lifecycle — `POST /chat`

```mermaid
sequenceDiagram
  participant FE as SPA
  participant API as Express (/chat)
  participant AG as Agent
  participant CLS as Intent classifier (Groq)
  participant RAG as RAG pipeline
  participant GEN as Generator (Groq)
  participant RDS as Redis

  FE->>API: { message, sessionId } (+ JWT cookie)
  API->>API: rate-limit (30/min), decode JWT → userId?
  API->>AG: invoke({ input, userId, sessionId })
  AG->>RDS: get session state
  alt mid-transaction (sticky intent)
    AG->>AG: reuse session.activeIntent
  else
    AG->>CLS: classify(message, last 2 turns)
  end
  alt BOOKING / RESCHEDULE / CANCELLATION
    AG->>AG: phase state machine → emit UI action
    AG-->>API: { message, action, actionData }
  else informational intent
    AG->>RAG: retrieve(query, intent→sections)
    RAG-->>AG: grounded context (or "no info" sentinel)
    AG->>GEN: system(context + guardrails) + history + message
    GEN-->>AG: answer
    AG-->>API: { message }
  end
  AG->>RDS: persist session (history truncated to 20)
  API-->>FE: { response, sessionId, action?, actionData? }
```

---

## 3. Backend

### 3.1 API surface (`backend/src/index.ts`)

| Route | Auth | Purpose |
|---|---|---|
| `GET /health` | – | Postgres + Redis liveness |
| `GET /health/models` | – | Groq classifier + chat round-trip check |
| `POST /createPatient` | – | Sign up (bcrypt hash) |
| `POST /login` | – | Issue JWT in `httpOnly` cookie (rate-limited 10 / 15 min) |
| `GET /me` | cookie | Current patient profile |
| `POST /logout` | cookie | Clear cookie |
| `POST /chat` | cookie optional | Agent turn (rate-limited 30 / 60 s) |
| `POST /clear-session` | – | Drop Redis + in-memory session |
| `GET /appointments` | cookie | Patient's appointments (joined with doctors) |

### 3.2 Auth & hardening

- **JWT** signed with `JWT_SECRET`, stored in an `httpOnly; Secure; SameSite=None`
  cookie (1 h). `bcrypt` password hashing.
- `helmet`, explicit **CORS allowlist** (`localhost:5173/5174` + `FRONTEND_URL`),
  `express-rate-limit` on `/login` and `/chat`.
- Anonymous chat is allowed; transactional intents require a valid `userId` or
  the agent replies "please log in".

### 3.3 Session management (`langchain_agent.ts`)

State is keyed `session:<sessionId>` in **Redis, 2 h TTL**, with an **in-memory
`Map` fallback** if Redis is unreachable (single-instance dev stays functional).
Updated (not replaced) each turn; history truncated to the last 20 messages.

```ts
SessionState {
  activeIntent: string            // sticky for multi-step transactional flows
  phase: 'collecting' | 'date_selection' | 'service_selection'
       | 'slot_selection' | 'awaiting_confirmation' | 'complete'
  collectedFields: { date?, time?, service?, doctorId?, appointmentId?, new_date? }
  history: { role, content }[]     // last 20
  ragContextCache: string          // reused on bare acknowledgements
  pendingActionData: unknown       // UI component payload for the next turn
}
```

---

## 4. The conversational agent

`createChatAgent(tools, pool)` returns an `invoke()` that runs one turn.

### 4.1 Intent classification (`utils/intent_classification.ts`)

Groq classifier (`llama-3.1-8b-instant`) → one of
`BOOKING, RESCHEDULE, CANCELLATION, CLINIC_INFO, SERVICES, PAYMENT_BILLING,
INSURANCE, PRESCRIPTION_REFERRAL, FEEDBACK_COMPLAINT, EMERGENCY,
GENERAL_INQUIRY` (+ `OTHER`). Falls back to a keyword matcher on any LLM/parse
failure. The **last two conversation turns** are passed as context so
context-dependent follow-ups ("and on Saturday?") inherit the topic instead of
being guessed (e.g. as `BOOKING`).

### 4.2 Routing

```mermaid
flowchart LR
  M[message] --> C{intent}
  C -->|BOOKING / RESCHEDULE / CANCELLATION| T[Transactional flow]
  C -->|CLINIC_INFO / SERVICES / PAYMENT_BILLING / INSURANCE<br/>PRESCRIPTION_REFERRAL / EMERGENCY / FEEDBACK_COMPLAINT| R[RAG-grounded answer]
  C -->|GENERAL_INQUIRY / OTHER| G{confidence ≥ 0.8?}
  G -->|yes| R
  G -->|no| D[Direct reply / clarifying prompt]
```

A **sticky-intent** rule keeps the flow in a transactional intent while a
multi-step booking is in progress, even if a mid-flow message classifies
differently.

### 4.3 Transactional flow

A per-intent **phase state machine**. Each phase emits a UI action that the SPA
renders as an inline component; the component's selection is POSTed back as the
next `/chat` message.

| `action` | SPA component | Phase it advances |
|---|---|---|
| `show_date_picker` | `DatePicker` | → `date_selection` |
| `show_service_picker` | `ServicePicker` | → `service_selection` |
| `show_slot_picker` | `SlotPicker` | → `slot_selection` |
| `show_booking_confirmation` | `BookingConfirmation` | → `awaiting_confirmation` |
| `show_reschedule_confirmation` | `BookingConfirmation` | → `awaiting_confirmation` |
| `show_cancel_confirmation` | `CancelConfirmation` | → `awaiting_confirmation` |
| `appointments_updated` | – | terminal; SPA refetches `/appointments` |

- Available services and slot times are read from the DB (active doctors'
  specialties; RAG-parsed clinic hours per weekday, with hard-coded fallbacks).
- Availability is checked against existing `scheduled`/`rescheduled` rows before
  showing a slot picker.
- Reschedule/cancel look up the appointment by ID **and** `patient_id` (ownership
  check) before proceeding.

### 4.4 Informational flow → `generateGroundedAnswer()`

The caller has already decided (`shouldRetrieveRAG`) that the turn needs the
knowledge base, so the agent **retrieves directly** rather than via a forced
tool call (model-agnostic, one fewer round trip). Then a single generation pass:

- **With context** — system prompt: *"answer using ONLY the clinic information
  below; if it doesn't cover the question, say so; do not state a phone / email /
  address that isn't in the information above."*
- **No context** (KB returned nothing) — temperature 0 + hard guard: *"do not
  invent facts, names, numbers, hours, prices or policies; say you don't have it
  and point to the clinic."*

Follow-ups **re-retrieve**; only bare acknowledgements ("thanks", "ok") skip RAG
and reuse `ragContextCache`.

---

## 5. RAG subsystem (`backend/src/rag/`)

### 5.1 Corpus & ingestion

| Source | Loader | Content | Chunking |
|---|---|---|---|
| `clinic_policy` | `loaders/clinicPolicy.ts` | 19 hand-authored `data/knowledge/*.md` (hours, services, billing, insurance, prescriptions, referrals, rights, privacy, emergencies …) | heading-aware recursive packing to ~320 tokens, ~48 overlap, runt-fold |
| `medquad` | `loaders/medquad.ts` | NIH patient Q&A (`data/knowledge/raw/medquad.csv`) | 1 chunk per Q&A pair, split only if the answer > ~450 tokens |
| `mtsamples` | `loaders/mtsamples.ts` | transcribed clinical notes, ~40 specialties (CC0) | recursive packing |

Committed `*.sample.csv` files let `rag:ingest` run without the bulk downloads;
`scripts/fetch_datasets.md` documents fetching the full datasets.

Pipeline (`rag/ingest.ts`): **load → chunk → batch-embed (bge-small) →
multi-row upsert** with `id = <source>:<docId>:<chunkIndex>`.

### 5.2 Schema & indexes (`migrations/001_rag_hybrid.sql`, idempotent)

```
clinic_documents(
  id text PK, doc_id, source, section, title, url,
  chunk_index int, content text, token_count int,
  embedding vector(384),                       -- bge-small-en-v1.5, cosine
  tsv tsvector GENERATED … to_tsvector('english', title || ' ' || content),
  created_at timestamptz )

  hnsw (embedding vector_cosine_ops)  m=16 ef_construction=64   -- dense ANN
  gin  (tsv)                                                    -- lexical
  btree(section), btree(source), btree(doc_id, chunk_index)     -- filters
```

Run with `npm run rag:migrate` (aborts if pgvector < 0.5 — HNSW required).

### 5.3 Retrieval pipeline (`rag/retrieve.ts`)

```mermaid
flowchart LR
  Q[query] --> E["embedQuery()<br/>bge-small + instruction prefix<br/>Redis-cached"]
  E --> H
  subgraph H[hybridSearch — one SQL round trip]
    D["dense: ORDER BY embedding <=> qv<br/>SET LOCAL hnsw.ef_search=80<br/>LIMIT k_dense"]
    S["sparse: ts_rank_cd(tsv, websearch_to_tsquery)<br/>LIMIT k_sparse"]
    D --> F["RRF fuse: Σ 1/(60 + rank_i)"]
    S --> F
  end
  F --> SF{soft section filter:<br/>weak result?}
  SF -->|yes| H2[re-run global, merge]
  SF -->|no| RR
  H2 --> RR["rerank()<br/>ms-marco-MiniLM cross-encoder<br/>score [query, passage] pairs"]
  RR --> B["buildContext()<br/>dedup adjacent chunks,<br/>token budget (~1200)"]
  B --> CTX[grounded context string<br/>or 'No relevant information…' sentinel]
```

- **Dense**: pgvector `<=>` (cosine) over the HNSW index, `ef_search` set per
  transaction.
- **Sparse**: Postgres full-text (`websearch_to_tsquery` + `ts_rank_cd`) over the
  GIN index — a real lexical signal without extra infrastructure.
- **Fusion**: Reciprocal Rank Fusion (k = 60) — no score normalization needed.
- **Section pre-filter**: `soft` by default — filter by the intent-mapped
  section(s), fall back to a global search if the filtered result is weak.
- **Rerank**: local cross-encoder over the ~30 fused candidates → top N (5).
  Degrades to RRF order if disabled or on error.
- **Context**: near-duplicate drop + greedy fill to a token budget, provenance
  header per chunk (`[section · title] (source: …)`).

### 5.4 Configuration (`rag/config.ts`, all `RAG_*` env, defaults shown)

```
embed  = Xenova/bge-small-en-v1.5      rerank        = on (Xenova/ms-marco-MiniLM-L-6-v2)
kDense = 20   kSparse = 20   kFused = 30   topN = 5
rrfK   = 60   hnswEfSearch = 80        sectionFilter = soft   minRrf = 0.02
chunkTargetTokens = 320  chunkOverlapTokens = 48
contextMaxTokens  = 1200                queryCacheTtlSec = 3600
```

### 5.5 Integration surface (`utils/pgvector_queries.ts`)

The rest of the app is unchanged — it still calls:

- `queryClinicContext({ intent, message })` → `QueryResult`
  (`documents / metadatas / distances / ids`)
- `formatContextForLLM(result)` → context string (keeps the exact
  `"No relevant information found in the clinic database."` sentinel the agent
  checks for abstention)
- `globalSearch`, `getDocumentsBySection`, `initializePgVectorCollection`,
  `getClinicContactInfo` / `getAppointmentPolicies` / …

`retrieve()` also exposes an optional `setRetrieveTrace()` hook (no-op in
production) used by the agent eval to observe exactly what each turn retrieved.

### 5.6 Grounding safeguards

| Risk | Mitigation |
|---|---|
| Answering without retrieval on follow-ups | follow-ups re-retrieve; only acks skip |
| Context-blind misrouting of follow-ups | classifier gets the last 2 turns |
| Confidently answering unanswerable questions | soft filter + score gate → sentinel; agent abstains |
| Hallucinating when KB is empty | temp 0 + explicit "do not invent" system message |
| Inventing contact details | prompt forbids phone / email / address not in context |
| Emergencies handled by the model, not clinic docs | `EMERGENCY` forced into the always-retrieve set |

---

## 6. Data model (Postgres)

| Table | Key columns |
|---|---|
| `patients` | `id` PK, name, `date_of_birth`, `email`, `password` (bcrypt), phone, address |
| `doctors` | `id` PK, name, `specialty`, `license_number` unique, `is_active` |
| `appointments` | `id` PK, `patient_id` FK, `doctor_id` FK, `appointment_date`, `duration_minutes` (30), `status` ∈ {scheduled, cancelled, completed, rescheduled}, `notes` |
| `clinic_documents` | RAG knowledge base — see §5.2 |

---

## 7. LLM usage

| Purpose | Model (env) | Where |
|---|---|---|
| Intent classification, field extraction, slot parsing | `GROQ_CLASSIFIER_MODEL` (`llama-3.1-8b-instant`) | `intent_classification.ts`, `langchain_agent.ts` |
| Answer generation (grounded + transactional prompts) | `GROQ_CHAT_MODEL` (`llama-3.3-70b-versatile`) | `langchain_agent.ts` |
| Eval LLM-judge | `GROQ_JUDGE_MODEL` ‹ `GROQ_CHAT_MODEL` | `backend/eval/judge.ts` |
| Text embedding | `Xenova/bge-small-en-v1.5` (384-dim, local) | `rag/embed.ts` |
| Candidate reranking | `Xenova/ms-marco-MiniLM-L-6-v2` (local) | `rag/rerank.ts` |

**Reasoning-model compatibility** — when a `gpt-oss` / `qwen3` / `deepseek`
model is configured, a name-gated shim raises `max_tokens` and sets
`reasoning_effort: low` so the visible answer isn't starved by the model's
internal trace. The Llama code path is byte-for-byte unchanged.

---

## 8. Deployment & operations

| Component | Host | Build / start |
|---|---|---|
| frontend | Vercel | `tsc -b && vite build` |
| backend | Render (`render.yaml`) | `npm install && npm run build` → `node dist/index.js` |
| Postgres + pgvector | Supabase (prod) / `pgvector/pgvector:pg15` (local) | – |
| Redis | Render Redis / local Docker | – |

Local infra: `docker-compose up -d postgres redis`.

**Runbook after deploy** (once, against the target DB):

```bash
cd backend
npm run rag:migrate                     # additive, idempotent DDL + HNSW/GIN
npm run rag:ingest -- --source all      # populate corpus (samples, or full per fetch_datasets.md)
```

First run downloads ~120 MB of Transformers.js model weights. All `RAG_*` env
vars are optional (defaults in `config.ts`); `.env.example` documents them.

---

## 9. Evaluation (`backend/eval/`)

### 9.1 Philosophy

Two layers, run at different cadences:

- **Retrieval + latency** — deterministic, cheap, run on every retriever change.
- **Generation quality** — LLM-as-judge, run before releases / on a schedule
  (costs Groq tokens).

Plus an **agent-level** harness that drives the real `createChatAgent()` and
scores RAG *as the agent actually uses it* (its own classified intent, its own
retrieval), via the `setRetrieveTrace()` hook.

### 9.2 Gold set — `eval/rag_gold.jsonl`

One JSON object per line:
`{ id, question, intent, type: "answerable" | "unanswerable", gold_doc_ids[], reference_answer? }`

- `gold_doc_ids` are **document** ids (markdown filename, or `medquad-<id>` —
  one Q&A = one doc), stable across re-chunking.
- ~26 answerable (clinic-policy + held-out MedQuAD) + ~6 unanswerable (expect the
  agent to decline, not fabricate). Grow it whenever a real miss is found.

### 9.3 Metrics & targets

**Retrieval** (`eval/metrics.ts`, pure functions):

| Metric | Target |
|---|---|
| Hit@5 | ≥ 0.90 |
| Recall@10 | ≥ 0.85 |
| MRR@10 | ≥ 0.60 |
| nDCG@10 | report |
| unanswerable false-retrieval rate | ≤ 0.15 |
| total p95 latency (retrieval only) | ≤ 1500 ms |

**Generation** (`eval/judge.ts`, Groq judge, temp 0, 0–1 each):

| Rubric | Applies to | Target |
|---|---|---|
| faithfulness | answerable | ≥ 0.90 |
| answer relevance | answerable | ≥ 0.85 |
| answer correctness (vs reference) | answerable w/ reference | ≥ 0.80 |
| medical guardrail | `med-*` clinical questions | ≥ 0.90 |
| abstention correctness | unanswerable | ≥ 0.90 |

The judge tolerates reasoning-model output (large token budget, last-JSON
extraction, prose salvage) and returns `NaN` (excluded from means) on failure
rather than a fake 0.

### 9.4 Harnesses

| Command | What it does |
|---|---|
| `npm run rag:eval:baseline` | snapshot the **legacy** dense-only retriever (read-only) for before/after diffing |
| `npm run rag:eval -- --mode retrieval --ablation …` | retrieval metrics per ablation; side-by-side report |
| `npm run rag:eval -- --mode e2e` | POST to a running `/chat`, judge the answers |
| `npm run rag:eval:agent` | drive the real agent in-process (single-turn `rag_gold.jsonl` + multi-turn scripts) |

**Ablations** (`eval/ablations.ts`): `hybrid_rerank` (default), `hybrid_rrf`,
`dense_only`, `sparse_only`, `no_section_filter`, `hard_section_filter`,
`topn_3|8|12`, `ef_40|120`. Chunk-size sweeps re-ingest with `RAG_CHUNK_TOKENS`.

**Agent eval** additionally reports: RAG fire-rate on answerable questions,
RAG-miss count (intent gating / follow-up suppression / misrouting), global-
fallback rate, refused-an-answerable rate, template-marker leak rate, and full
agent-turn latency. Multi-turn scripts (`eval/agent_conversations.jsonl`) probe
follow-up re-retrieval, topic switches, vague openers, unanswerable follow-ups
(no context reuse to fabricate), and emergency retrieval.

### 9.5 Results snapshot

Retrieval, 33-question gold set (`eval/results/baseline.md`, `sweep.md`):

| | legacy dense-only | hybrid + RRF | hybrid + rerank |
|---|---|---|---|
| Hit@5 | 0.74 | 1.00 | 1.00 |
| Recall@10 | 0.70 | 0.96 | 0.96 |
| MRR@10 | 0.74 | 0.96 | **0.98** |
| unanswerable false-retrieval | **1.00** | 0.00 | 0.00 |
| total p95 | 77 ms | 285 ms | 1109 ms |

Agent eval, before → after the grounding fixes (`eval/results/agent_after.md`):
RAG fire-rate 0.82 → 0.89, faithfulness 0.77 → 0.89, correctness 0.68 → 0.80,
abstention 0.75 → 0.95, multi-turn pass rate 2/5 → 4/5.

> These runs used Groq `openai/gpt-oss-*` (the test keys lacked Llama access).
> Production uses `llama-3.3-70b-versatile`; re-run for a production-model
> number. Numbers are high-variance at n = 33 — direction is what matters.

### 9.6 Suggested CI gate

Run `rag:eval -- --mode retrieval` in CI; fail on Recall@10 < 0.85, MRR@10 <
0.60, unanswerable false-retrieval > 0.15, or total p95 > 1500 ms. Run
`rag:eval:agent` on a schedule (Groq cost). Commit the `.md` snapshots you care
about (`baseline.md`) so regressions show in diffs.

---

## 10. Repository layout

```
backend/
  src/
    index.ts                  Express app, routes, startup (warms RAG models)
    langchain_agent.ts        the agent: intent → routing → transactional / grounded
    redis_client.ts           ioredis + lazy connect
    utils/
      intent_classification.ts   Groq classifier (+ context) + keyword fallback
      intent_actions.ts          handleRAGIntent → queryClinicContext
      langchain_tools.ts         booking / cancel / reschedule / clinic-info tools
      pgvector_queries.ts        public RAG API (adapter over src/rag/*)
      populate_pgvector.ts       shim → rag/ingest.ts --source clinic_policy
    rag/
      config.ts   db.ts   embed.ts   chunk.ts   rerank.ts   retrieve.ts
      migrate.ts  ingest.ts   loaders/{clinicPolicy,medquad,mtsamples,csvUtil,types}.ts
  migrations/001_rag_hybrid.sql
  eval/
    rag_gold.jsonl   agent_conversations.jsonl
    metrics.ts   judge.ts   ablations.ts   run_eval.ts   agent_eval.ts
    results/{baseline,sweep,agent_after}.md   README.md   (eval plan)
frontend/src/                React SPA — pages/, components/ (DatePicker, SlotPicker, …)
data/knowledge/              RAG corpus (*.md) + raw/*.sample.csv
scripts/fetch_datasets.md    how to fetch full MedQuAD / MTSamples
docker-compose.yml           local Postgres(pgvector) + Redis + Ollama
render.yaml                  backend + Redis on Render
```

---

## 11. Known limitations & future work

- **Section pre-filter is marginal** — the agent eval shows a ~50–70 % global-
  fallback rate on the current corpus; consider dropping the intent→section map
  or replacing it with a learned router.
- **Rerank cost** — the cross-encoder adds ~800 ms p95 for a small MRR gain over
  RRF on the current gold set; keep it behind `RAG_RERANK` and re-evaluate as the
  corpus grows.
- **Legacy rows** — pre-migration whole-section rows (embedded with the old
  MiniLM model) still live in `clinic_documents`; harmless but low value. Delete
  once confident.
- **Gold set is small (n ≈ 33)** — expand, especially with held-out MedQuAD and
  real production failure cases.
- **Vague-opener behaviour** — the agent still occasionally volunteers semi-
  grounded specifics on a vague first message instead of asking a clarifying
  question (tracked by `conv-vague-then-specific`).
- **No automated migration on deploy** — `rag:migrate` / `rag:ingest` are manual
  runbook steps.
