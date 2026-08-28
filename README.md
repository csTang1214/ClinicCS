# ClinicCS

An AI-powered customer service platform for a clinic. Patients can sign up, log in, and chat with an LLM-driven assistant to book, reschedule, or cancel appointments, ask about clinic policies, and get answers pulled from clinic documents via retrieval-augmented generation (RAG).

## Features

- **Conversational booking** — a LangChain agent with tool-calling handles booking, cancelling, and rescheduling appointments through natural language.
- **Clinical info / RAG** — clinic policy and FAQ content is embedded into pgvector and retrieved to ground the assistant's answers.
- **Auth** — email/password signup and login with JWT stored in an HTTP-only cookie, bcrypt-hashed passwords.
- **Session-aware chat** — conversation state is cached in Redis so the agent keeps context across turns.
- **Account & appointments** — logged-in patients can view their profile and upcoming/past appointments.

## Architecture

```
frontend/   React + TypeScript + Vite SPA (pages: Home, Login, Signup, Account, Chat, Policy)
backend/    Express + TypeScript API, LangChain agent, Groq-hosted LLMs, Postgres (pgvector), Redis
chatbot/    Local model experimentation: fine-tuning notebooks and Ollama Modelfiles (not used in production)
```

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for the full system design — the agent, the hybrid RAG pipeline, the data model, and the evaluation harness.

In production, the frontend is deployed on Vercel and the backend on Render (see [`render.yaml`](render.yaml)); Postgres and Redis are provisioned separately (e.g. Supabase for Postgres, Render Redis).

Locally, [`docker-compose.yml`](docker-compose.yml) spins up Postgres (with the pgvector extension), Redis, and an optional Ollama container for local model testing.

## Getting started

### Prerequisites

- Node.js 20+
- Docker (for local Postgres/Redis)
- A [Groq](https://groq.com/) API key (used for the chat and intent-classification models)

### 1. Start local infrastructure

```bash
docker-compose up -d postgres redis
```

### 2. Configure environment variables

Create a `.env` file in the project root (and/or `backend/`) with:

```
jwtSecret=your-secret-key

DB_HOST=localhost
DB_PORT=5433
DB_NAME=clinic_db
DB_USER=postgres
DB_PASSWORD=postgres

GROQ_API_KEY=your-groq-api-key
GROQ_CHAT_MODEL=llama-3.3-70b-versatile
GROQ_CLASSIFIER_MODEL=llama-3.1-8b-instant

REDIS_URL=redis://localhost:6379
```

For the frontend, create `frontend/.env` with:

```
VITE_BACKEND_URL=http://localhost:5000
```

### 3. Install dependencies and run

```bash
# Backend
cd backend
npm install
npm run dev        # http://localhost:5000

# Frontend (in a separate terminal)
cd frontend
npm install
npm run dev         # http://localhost:5173
```

### 4. Seed the vector store (optional, for RAG)

```bash
cd backend
npx tsx src/utils/populate_pgvector.ts
```

## API overview

| Method | Route             | Description                          |
|--------|--------------------|---------------------------------------|
| GET    | `/health`          | Health check (Postgres + Redis)       |
| GET    | `/health/models`   | Verifies Groq model connectivity      |
| POST   | `/createPatient`   | Sign up a new patient                 |
| POST   | `/login`           | Log in, sets an auth cookie           |
| POST   | `/logout`          | Clears the auth cookie                |
| GET    | `/me`               | Get the current authenticated patient |
| GET    | `/appointments`    | List the current patient's appointments |
| POST   | `/chat`            | Send a message to the chat agent      |
| POST   | `/clear-session`   | Clear a chat session's history        |

See [`backend/README.md`](backend/README.md) for backend-specific setup and [`frontend/README.md`](frontend/README.md) for the frontend template details.

## Tech stack

- **Frontend:** React, TypeScript, Vite, TanStack Query
- **Backend:** Express, TypeScript, LangChain / LangGraph, Groq SDK
- **Data:** PostgreSQL with pgvector, Redis
- **Deployment:** Vercel (frontend), Render (backend + Redis)
