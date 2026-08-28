# RAG eval — sweep

Run: 2026-08-27T23:17:27.474Z

## dense_only

| metric | value |
|---|---|
| Hit@5 | 1.000 |
| Recall@5 | 1.000 |
| Recall@10 | 1.000 |
| Recall@20 | 1.000 |
| Precision@5 | 0.222 |
| MRR@10 | 0.870 |
| nDCG@10 | 0.900 |
| unanswerable false-retrieval | 0.000 (n=6) |
| embed p50 / p95 ms | 15 / 29 |
| search+rerank p50 / p95 ms | 249 / 285 |
| total p50 / p95 ms | 264 / 314 |

## sparse_only

| metric | value |
|---|---|
| Hit@5 | 0.481 |
| Recall@5 | 0.481 |
| Recall@10 | 0.481 |
| Recall@20 | 0.481 |
| Precision@5 | 0.111 |
| MRR@10 | 0.463 |
| nDCG@10 | 0.462 |
| unanswerable false-retrieval | 0.000 (n=6) |
| embed p50 / p95 ms | 15 / 23 |
| search+rerank p50 / p95 ms | 247 / 260 |
| total p50 / p95 ms | 262 / 283 |

## hybrid_rrf

| metric | value |
|---|---|
| Hit@5 | 1.000 |
| Recall@5 | 0.963 |
| Recall@10 | 0.963 |
| Recall@20 | 0.963 |
| Precision@5 | 0.207 |
| MRR@10 | 0.963 |
| nDCG@10 | 0.944 |
| unanswerable false-retrieval | 0.000 (n=6) |
| embed p50 / p95 ms | 14 / 23 |
| search+rerank p50 / p95 ms | 247 / 262 |
| total p50 / p95 ms | 261 / 285 |

## hybrid_rerank

| metric | value |
|---|---|
| Hit@5 | 1.000 |
| Recall@5 | 0.963 |
| Recall@10 | 0.963 |
| Recall@20 | 0.963 |
| Precision@5 | 0.207 |
| MRR@10 | 0.981 |
| nDCG@10 | 0.955 |
| unanswerable false-retrieval | 0.000 (n=6) |
| embed p50 / p95 ms | 45 / 67 |
| search+rerank p50 / p95 ms | 736 / 1042 |
| total p50 / p95 ms | 781 / 1109 |
