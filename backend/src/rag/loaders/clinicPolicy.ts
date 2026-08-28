// rag/loaders/clinicPolicy.ts — hand-authored clinic knowledge base.
// Reads data/knowledge/*.md, each with YAML-ish front-matter:
//   ---
//   section: Payments & Billing
//   title: Insurance & Coverage
//   ---
import fs from 'fs';
import path from 'path';
import { recursiveChunk } from '../chunk.js';
import { ragConfig } from '../config.js';
import { Loader, RawChunk, KNOWLEDGE_DIR } from './types.js';

interface FrontMatter { section?: string; title?: string; [k: string]: string | undefined; }

function parseFrontMatter(raw: string): { fm: FrontMatter; body: string } {
  const m = raw.match(/^---\s*\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/);
  if (!m) return { fm: {}, body: raw };
  const fm: FrontMatter = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.*)$/);
    if (kv) fm[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, '');
  }
  return { fm, body: raw.slice(m[0].length) };
}

export const clinicPolicyLoader: Loader = {
  name: 'clinic_policy',
  async load({ limit }): Promise<RawChunk[]> {
    if (!fs.existsSync(KNOWLEDGE_DIR)) {
      console.warn(`[loader:clinic_policy] ${KNOWLEDGE_DIR} not found — nothing to load`);
      return [];
    }
    const files = fs.readdirSync(KNOWLEDGE_DIR)
      .filter(f => f.toLowerCase().endsWith('.md'))
      .sort();

    const out: RawChunk[] = [];
    for (const file of files) {
      const raw = fs.readFileSync(path.join(KNOWLEDGE_DIR, file), 'utf-8');
      const { fm, body } = parseFrontMatter(raw);
      const docId = file.replace(/\.md$/i, '');
      const section = fm.section || 'Clinic Information';
      const baseTitle = fm.title || docId.replace(/[-_]/g, ' ');

      const chunks = recursiveChunk(body, {
        targetTokens: ragConfig.chunkTargetTokens,
        overlapTokens: ragConfig.chunkOverlapTokens,
      });

      chunks.forEach((c, i) => {
        const heading = c.headingPath.length ? c.headingPath.join(' › ') : baseTitle;
        out.push({
          source: 'clinic_policy',
          docId,
          chunkIndex: i,
          section,
          title: heading,
          url: fm.url || null,
          content: c.content,
        });
      });
    }
    return typeof limit === 'number' ? out.slice(0, limit) : out;
  },
};
