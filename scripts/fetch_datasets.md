# Fetching the RAG datasets

The hybrid RAG corpus is built from three sources:

| Source | In repo? | Rows (full) | Licence |
|--------|----------|-------------|---------|
| `clinic_policy` | ✅ `data/knowledge/*.md` | ~16 docs → few hundred chunks | ours |
| `medquad` | sample only | ~16k Q&A after dedup | NIH MedQuAD, research use |
| `mtsamples` | sample only | ~5k notes | CC0 (public domain) |

`npm run rag:ingest -- --source all` works immediately on the committed
`*.sample.csv` files. To run at real scale, download the full datasets into
`data/knowledge/raw/` using the steps below, then re-ingest.

> These are **manual downloads** — review each dataset's terms before use. The
> project does not redistribute them.

---

## MedQuAD  →  `data/knowledge/raw/medquad.csv`

Target schema: `id,question,answer,focus,url`

### Option A — Hugging Face (`lavita/MedQuAD`, parquet)

```bash
pip install pandas pyarrow huggingface_hub
python - <<'PY'
import pandas as pd
from huggingface_hub import hf_hub_download

f = hf_hub_download("lavita/MedQuAD", "data/train-00000-of-00001.parquet", repo_type="dataset")
df = pd.read_parquet(f)

# normalise column names across MedQuAD mirrors
ren = {"question":"question","answer":"answer","Question":"question","Answer":"answer",
       "document_id":"id","document_url":"url","question_focus":"focus","focus":"focus"}
df = df.rename(columns={k:v for k,v in ren.items() if k in df.columns})
for c in ["id","question","answer","focus","url"]:
    if c not in df.columns: df[c] = ""
df = df[["id","question","answer","focus","url"]].dropna(subset=["question","answer"])
df = df[df["answer"].str.len() > 0].drop_duplicates(subset=["question","answer"])
df.to_csv("data/knowledge/raw/medquad.csv", index=False)
print(len(df), "rows written")
PY
```

### Option B — Kaggle (`keivalya/MedQuad-MedicalQnADataset`, CSV)

```bash
pip install kaggle           # needs ~/.kaggle/kaggle.json
kaggle datasets download -d keivalya/MedQuad-MedicalQnADataset -p data/knowledge/raw --unzip
# that CSV has columns: qtype,Question,Answer — the loader accepts them as-is,
# just rename the file:
mv data/knowledge/raw/medquad_alldata.csv data/knowledge/raw/medquad.csv   # name may vary
```

---

## MTSamples  →  `data/knowledge/raw/mtsamples.csv`

```bash
pip install kaggle
kaggle datasets download -d tboyle10/medicaltranscriptions -p data/knowledge/raw --unzip
mv "data/knowledge/raw/mtsamples.csv" "data/knowledge/raw/mtsamples.csv"   # already correct name
```

Columns used: `description, medical_specialty, sample_name, transcription`.

---

## Ingest

```bash
cd backend
npm run rag:migrate                       # once — schema + HNSW/GIN indexes
npm run rag:ingest -- --source all --truncate
# or a subset while iterating:
npm run rag:ingest -- --source medquad --limit 5000
```

Check the result:

```bash
docker compose exec postgres psql -U postgres -d clinic_db \
  -c "select source, count(*) from clinic_documents group by source;"
```
