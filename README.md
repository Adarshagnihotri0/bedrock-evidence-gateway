# Agent Memory: evidence → knowledge → retrieval

**Long-term memory for AI coding agents, built so that memory is reproducible.** Every agent session already leaves evidence behind: git diffs, terminal output, test results, conversation turns. This project turns that evidence into deduplicated, content-addressed knowledge and retrieves it by meaning in later sessions. It sits behind an Anthropic/OpenAI-compatible Bedrock proxy so agents get memory without changing anything.

```
 agent session
      │  (proxy: /v1/messages, /v1/chat/completions → AWS Bedrock)
      ▼
┌──────────────┐   ┌──────────────────┐   ┌───────────────────┐   ┌──────────────────┐
│  Collectors  │──►│ Evidence layer   │──►│ Knowledge layer   │──►│ Projection layer │
│ git, terminal│   │ canonical JSON,  │   │ extractors →      │   │ embeddings →     │
│ tests, chat  │   │ SHA-256 identity,│   │ (type, subject,   │   │ Neo4j vector     │
│              │   │ provenance, PG   │   │ predicate, object)│   │ index            │
└──────────────┘   └──────────────────┘   └───────────────────┘   └────────┬─────────┘
                                                                           │
                                              query → embed → vector search → hydrate from Postgres
```

## The problem

Agents start every session from zero. Vector-only memory answers "what text looks similar", not "what do we know about `AuthService`". A memory that can't be replayed can't be trusted: if re-running ingestion gives different results, you can't tell a regression from noise.

## Approach

The system is built in layers. Each layer is **frozen** behind written invariants before the next one starts.

| Layer | Guarantees | Docs |
|---|---|---|
| **1. Evidence** (frozen) | Canonical serialization (RFC-0001, cross-language test vectors) · SHA-256 content addressing · global dedup · full provenance · 10 evidence types in Postgres JSONB | [`docs/architecture/phase1`](docs/architecture/phase1) |
| **2. Knowledge** (frozen) | Knowledge identity = `SHA256(canonical(type, subject, predicate, object))`; confidence and context are metadata, never identity · deterministic ordering · byte-for-byte replay (invariants K1–K14) | [`docs/architecture/phase2`](docs/architecture/phase2) |
| **3. Projection** (in progress) | Embeddings (Bedrock, OpenAI or a deterministic mock) projected into a Neo4j vector index; Postgres stays the source of truth (invariants G1–G8) | [`docs/architecture/phase3`](docs/architecture/phase3) |

## Design decisions

- **One hasher, one canonical form.** `src/pipeline/knowledge-hasher.ts` is the only place identity is computed. Pipeline, replay, tests and verification all call it, so they can't drift apart.
- **Postgres is truth, Neo4j is a projection.** The graph can be dropped and rebuilt from Postgres at any time. Retrieval hydrates results from Postgres, so a stale index can't return stale content.
- **Retrieval is deliberately dumb.** `VectorRetrievalService` runs query → embed → vector search → hydrate, with no ranking heuristics and no LLM. Ranking changes are measured against that baseline, not guessed.
- **Measure before tuning.** `evaluation/` has a graded relevance corpus (grade 1–3 per document, stable hashes that survive rebuilds). `npm run evaluate:retrieval-v2` reports Recall@1/5/10, MRR and NDCG from the same ground truth.
- **Providers behind interfaces.** Evidence, knowledge and embedding providers are swappable (`src/adapters/`, `src/embedding/`), with fake implementations for tests.

## Run it

Requires Node 20+, Postgres, Neo4j 5 (for retrieval) and AWS Bedrock access.

```bash
cp .env.example .env          # AWS_REGION, BEDROCK_MANTLE_API_KEY, DATABASE_URL, NEO4J_*
npm ci
npm run build && npm start    # proxy on $PORT (default 3000)

npm run ingest                # collect evidence → extract knowledge
npx ts-node scripts/create-vector-index.ts
npx ts-node scripts/embeddings-backfill.ts
npm run evaluate:retrieval-v2 # retrieval metrics against the corpus
```

## Tests and verification

```bash
npm test                      # jest: projection layer
npm run test:canonical        # canonical serialization vs. RFC-0001 vectors (set CANONICAL_VECTORS_DIR)
npm run verify:audit          # re-checks audit findings against the code
npm run docs:health           # docs link/structure checks (also runs in CI)
```

## Layout

```
src/
  server.ts, bedrock.ts, adapters.ts   Anthropic/OpenAI-compatible proxy to Bedrock
  evidence/                            git, terminal and test collectors
  pipeline/                            admission, knowledge extraction, hashing, ordering
  extractors/                          conversation and terminal-output extractors
  embedding/                           Bedrock / OpenAI / mock embedding providers
  projection/                          Neo4j backend
  retrieval/                           vector retrieval service + CLI
evaluation/                            graded retrieval corpus
docs/architecture/                     per-phase design, ADRs and invariants
docs/journal/                          dated engineering notes from each phase
```

## Status

A research project. The evidence and knowledge layers are frozen and replay-verified. Projection and retrieval work end to end; the v2 relevance corpus is still being filled in, so there are no published retrieval numbers yet. The proxy part has continued as [aiFlow](https://github.com/Adarshagnihotri0/aiFlow).
