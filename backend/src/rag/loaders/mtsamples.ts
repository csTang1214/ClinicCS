// rag/loaders/mtsamples.ts — real transcribed clinical notes across ~40
// specialties (Kaggle tboyle10/medicaltranscriptions, CC0).
// Expects data/knowledge/raw/mtsamples.csv (or .sample.csv) with columns:
//   description, medical_specialty, sample_name, transcription, keywords
import { recursiveChunk } from '../chunk.js';
import { ragConfig } from '../config.js';
import { Loader, RawChunk } from './types.js';
import { pickFile, readCsv, col, slugify } from './csvUtil.js';

export const mtsamplesLoader: Loader = {
  name: 'mtsamples',
  async load({ limit }): Promise<RawChunk[]> {
    const file = pickFile('mtsamples');
    if (!file) {
      console.warn('[loader:mtsamples] no data/knowledge/raw/mtsamples.csv — skipping (see scripts/fetch_datasets.md)');
      return [];
    }
    const rows = readCsv(file);
    const out: RawChunk[] = [];

    for (let r = 0; r < rows.length; r++) {
      if (typeof limit === 'number' && out.length >= limit) break;
      const row = rows[r];
      const transcription = col(row, 'transcription');
      if (!transcription || transcription.length < 40) continue;

      const specialty = col(row, 'medical_specialty') || 'General';
      const sampleName = col(row, 'sample_name') || `note-${r}`;
      const description = col(row, 'description');
      const docId = `mtsamples-${slugify(sampleName, String(r))}`;
      const body = description ? `${description}\n\n${transcription}` : transcription;

      const chunks = recursiveChunk(body, {
        targetTokens: ragConfig.chunkTargetTokens,
        overlapTokens: ragConfig.chunkOverlapTokens,
      });

      chunks.forEach((c, i) => {
        out.push({
          source: 'mtsamples',
          docId,
          chunkIndex: i,
          section: 'Clinical Notes',
          title: `${specialty.trim()} – ${sampleName.trim()}`.slice(0, 300),
          url: null,
          content: c.content,
        });
      });
    }
    console.log(`[loader:mtsamples] ${out.length} chunks from ${rows.length} rows (${file})`);
    return out;
  },
};
