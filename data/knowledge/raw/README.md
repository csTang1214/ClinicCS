# data/knowledge/raw

Bulk datasets for RAG ingestion. **Only `*.sample.csv` and this README are
committed** — the full downloads are git‑ignored (they are large and carry their
own licences).

The loaders (`backend/src/rag/loaders/`) automatically use `<name>.csv` if
present, otherwise fall back to `<name>.sample.csv`, so `npm run rag:ingest`
works out of the box on the samples.

| File | Loader | Full source |
|------|--------|-------------|
| `medquad.csv` | `medquad` | NIH MedQuAD — see `scripts/fetch_datasets.md` |
| `mtsamples.csv` | `mtsamples` | Kaggle `tboyle10/medicaltranscriptions` (CC0) |

### Expected columns

- **medquad.csv**: `id,question,answer,focus,url` (extra columns ignored;
  `Question`/`Answer` capitalisation also accepted)
- **mtsamples.csv**: `description,medical_specialty,sample_name,transcription,keywords`

Run `scripts/fetch_datasets.md`'s steps to produce the normalised `medquad.csv`.
