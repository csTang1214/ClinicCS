// rag/loaders/csvUtil.ts
import fs from 'fs';
import path from 'path';
import { parse } from 'csv-parse/sync';
import { RAW_DIR } from './types.js';

/**
 * Resolve a dataset file: prefer the full download, fall back to the small
 * committed sample so `rag:ingest` works without the big fetch.
 *   pickFile('medquad') -> raw/medquad.csv  or  raw/medquad.sample.csv
 */
export function pickFile(base: string, ext = 'csv'): string | null {
  const full = path.join(RAW_DIR, `${base}.${ext}`);
  const sample = path.join(RAW_DIR, `${base}.sample.${ext}`);
  if (fs.existsSync(full)) return full;
  if (fs.existsSync(sample)) return sample;
  return null;
}

export function readCsv(file: string): Record<string, string>[] {
  const text = fs.readFileSync(file, 'utf-8');
  return parse(text, {
    columns: true,
    skip_empty_lines: true,
    relax_quotes: true,
    relax_column_count: true,
    trim: true,
    bom: true,
  }) as Record<string, string>[];
}

/** case-insensitive column getter */
export function col(row: Record<string, string>, ...names: string[]): string {
  const keys = Object.keys(row);
  for (const n of names) {
    const k = keys.find(k => k.toLowerCase() === n.toLowerCase());
    if (k && row[k] != null && row[k] !== '') return row[k];
  }
  return '';
}

export function slugify(s: string, fallback: string): string {
  const out = s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
  return out || fallback;
}
