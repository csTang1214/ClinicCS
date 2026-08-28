// pgvector_queries.ts — public RAG API for the agent layer.
//
// Thin adapter over src/rag/*: intent -> section mapping, then the hybrid
// (dense + lexical) -> RRF -> cross-encoder rerank pipeline in rag/retrieve.ts.
// The exported shapes (QueryResult, queryClinicContext, formatContextForLLM,
// globalSearch, getDocumentsBySection, initializePgVectorCollection, and the
// getClinic*/getAppointment*/getPayment*/getEmergency* helpers) are unchanged
// so intent_actions.ts / langchain_agent.ts / langchain_tools.ts keep working.
import type { Pool } from 'pg';
import { sharedPool } from '../rag/db.js';
import { retrieve, buildContext, RetrievedChunk } from '../rag/retrieve.js';
import { ragConfig } from '../rag/config.js';

type QueryContext = {
  intent: string[];
  message: string;
  userId?: string | number | null;
};

export type QueryResult = {
  documents: string[];
  metadatas: Record<string, any>[];
  distances: number[];
  ids: string[];
};

const pool: Pool = sharedPool();

const intentSectionMap: Record<string, string[]> = {
  BOOKING: ['Appointments'],
  RESCHEDULE: ['Appointments'],
  CANCELLATION: ['Appointments'],
  CLINIC_INFO: ['Clinic Information'],
  SERVICES: ['Clinic Information'],
  PAYMENT_BILLING: ['Payments & Billing'],
  INSURANCE: ['Payments & Billing'],
  PRESCRIPTION_REFERRAL: ['Prescriptions & Referrals'],
  FEEDBACK_COMPLAINT: ['Patient Care & Rights'],
  EMERGENCY: ['Emergency Information'],
  GENERAL_INQUIRY: ['Clinic Information', 'Patient Care & Rights'],
  OTHER: [],
};

function toQueryResult(chunks: RetrievedChunk[]): QueryResult {
  return {
    documents: chunks.map(c => c.content),
    metadatas: chunks.map(c => ({
      section: c.section, title: c.title, source: c.source, url: c.url, docId: c.docId,
    })),
    distances: chunks.map(c => 1 - c.score),   // lower = closer, keeps old semantics
    ids: chunks.map(c => c.id),
  };
}

export async function initializePgVectorCollection(): Promise<number> {
  const result = await pool.query('SELECT COUNT(*) FROM public.clinic_documents');
  return parseInt(result.rows[0].count, 10);
}

export async function queryClinicContext(context: QueryContext): Promise<QueryResult> {
  const sections = Array.from(
    new Set(context.intent.flatMap(i => intentSectionMap[i] || [])),
  );
  const chunks = await retrieve(pool, { query: context.message, sections });
  return toQueryResult(chunks);
}

export function formatContextForLLM(results: QueryResult): string {
  // rebuild RetrievedChunk-ish objects for the shared budgeter
  const chunks: RetrievedChunk[] = results.documents.map((content, i) => ({
    id: results.ids[i] ?? String(i),
    docId: results.metadatas[i]?.docId ?? '',
    section: results.metadatas[i]?.section ?? 'Unknown',
    title: results.metadatas[i]?.title ?? null,
    source: results.metadatas[i]?.source ?? 'clinic',
    url: results.metadatas[i]?.url ?? null,
    content,
    rrf: 0,
    score: 1 - (results.distances[i] ?? 0),
  }));
  return buildContext(chunks);
}

export async function getDocumentsBySection(section: string): Promise<QueryResult> {
  const result = await pool.query(
    'SELECT id, section, title, source, url, content FROM public.clinic_documents WHERE section = $1 ORDER BY doc_id, chunk_index',
    [section],
  );
  return {
    documents: result.rows.map(r => r.content),
    metadatas: result.rows.map(r => ({ section: r.section, title: r.title, source: r.source, url: r.url })),
    distances: [],
    ids: result.rows.map(r => r.id),
  };
}

export async function globalSearch(query: string): Promise<QueryResult> {
  const chunks = await retrieve(pool, { query, sections: [], topN: Math.max(10, ragConfig.topN) });
  return toQueryResult(chunks);
}

export async function queryWithContext(
  context: QueryContext,
): Promise<{ context: string; rawResults: QueryResult }> {
  const results = await queryClinicContext(context);
  return { context: formatContextForLLM(results), rawResults: results };
}

export const getClinicContactInfo = () => getDocumentsBySection('Clinic Information');
export const getAppointmentPolicies = () => getDocumentsBySection('Appointments');
export const getPaymentInfo = () => getDocumentsBySection('Payments & Billing');
export const getEmergencyInfo = () => getDocumentsBySection('Emergency Information');
