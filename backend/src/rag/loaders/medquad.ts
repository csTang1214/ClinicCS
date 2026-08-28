// rag/loaders/medquad.ts — NIH patient-facing medical Q&A (MedQuAD).
// Expects a normalised CSV at data/knowledge/raw/medquad.csv (or .sample.csv):
//   id,question,answer,focus,url          (extra columns are ignored)
// scripts/fetch_datasets.md documents how to produce it.
import { qaChunk } from '../chunk.js';
import { ragConfig } from '../config.js';
import { Loader, RawChunk } from './types.js';
import { pickFile, readCsv, col, slugify } from './csvUtil.js';

export const medquadLoader: Loader = {
  name: 'medquad',
  async load({ limit }): Promise<RawChunk[]> {
    const file = pickFile('medquad');
    if (!file) {
      console.warn('[loader:medquad] no data/knowledge/raw/medquad.csv — skipping (see scripts/fetch_datasets.md)');
      return [];
    }
    const rows = readCsv(file);
    const out: RawChunk[] = [];

    for (let r = 0; r < rows.length; r++) {
      if (typeof limit === 'number' && out.length >= limit) break;
      const row = rows[r];
      const question = col(row, 'question', 'Question');
      const answer = col(row, 'answer', 'Answer');
      if (!question || !answer) continue;

      const focus = col(row, 'focus', 'Focus');
      const url = col(row, 'url', 'document_url') || null;
      const rawId = col(row, 'id', 'document_id');
      const docId = `medquad-${rawId || slugify(question, String(r))}`;

      const chunks = qaChunk(question, answer, {
        maxTokens: ragConfig.qaMaxTokens,
        targetTokens: ragConfig.chunkTargetTokens,
        overlapTokens: ragConfig.chunkOverlapTokens,
      });

      chunks.forEach((c, i) => {
        out.push({
          source: 'medquad',
          docId,
          chunkIndex: i,
          section: 'Medical Q&A',
          title: focus ? `${focus}: ${question}`.slice(0, 300) : question.slice(0, 300),
          url,
          content: c.content,
        });
      });
    }
    console.log(`[loader:medquad] ${out.length} chunks from ${rows.length} rows (${file})`);
    return out;
  },
};
