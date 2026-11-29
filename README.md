# Bedrock Evidence Gateway: reproducible memory for coding agents

**Long-term memory for AI coding agents, built so that memory is reproducible.** Every agent session leaves evidence behind: terminal runs, test results, git diffs, conversation turns. This project turns that evidence into deduplicated, content-addressed facts, retrieves them by meaning, and appends the relevant ones to the agent's next request through an Anthropic/OpenAI-compatible Bedrock proxy, with no change to the agent.

```
 ingest (npm run ingest)                                   agent request (proxy, MEMORY_RECALL=true)
      │                                                          │
┌─────▼────────┐   ┌────────────────────┐   ┌───────────────┐    │  latest user message
│  Collectors  │──►│ Evidence           │──►│ Knowledge     │    ▼
│ terminal,    │   │ canonical JSON,    │   │ (type,subject,│  embed → Neo4j vector search
│ tests, git,  │   │ SHA-256 identity   │   │ predicate,    │    → hydrate facts + evidence from Postgres
│ conversation │   │ incl. repo + type  │   │ object) + all │    → append <project_memory> to system prompt
└──────────────┘   └────────────────────┘   │ supporting    │       (400 ms budget, fails open)
                     Postgres (truth)       │ evidence      │
                                            └──────┬────────┘
                                                   │ projection (ingest / embeddings:backfill)
                                                   ▼
                                          Neo4j vector index (projection, rebuildable)
```

## The problem

Agents start every session from zero. Vector-only memory answers "what text looks similar", not "what do we know about `npm run build`". And memory that can't be replayed can't be trusted: if re-running ingestion gives different results, you can't tell a regression from noise.

## Guarantees, and where they are enforced

| Guarantee | How | Tested in |
|---|---|---|
| Same evidence is stored once | `evidence.content_hash` is UNIQUE; identity = SHA-256 of canonical `{repository, type, content}` | `tests/unit/pipeline.spec.ts` |
| Same output in two repos stays two events | repository and type are part of evidence identity | `pipeline.spec.ts` |
| Same fact is stored once, with every supporting evidence | knowledge identity = SHA-256 of canonical `(type, subject, predicate, object)`; support rows per evidence | `pipeline.spec.ts` |
| Concurrent writers converge on one fact | `INSERT … ON CONFLICT DO NOTHING`, then read the winner, inside one transaction | `pipeline.spec.ts` |
| Facts can be proven from evidence | `ReplayVerifier` re-hashes evidence and re-runs the extractors | `tests/unit/replay.spec.ts` |
| Canonical form matches RFC-0001 | one serializer (`src/pipeline/canonical.ts`) used everywhere; rejects NaN/Infinity rather than coercing | `canonical.spec.ts`, `npm run test:canonical` |
| Memory never blocks the agent | recall has a time budget and fails open | `tests/unit/recall.spec.ts` |
| Postgres is the source of truth | Neo4j holds only hash + embedding; every result is re-read from Postgres | `tests/projection` (needs Neo4j) |
| The projection is complete and re-runnable | nodes are MERGEd from Postgres by hash; only facts without a current embedding are embedded | `tests/unit/projection.spec.ts` |
| A query is only compared with vectors from its own model | every node records `embedding_model`; vector search filters on it | `projection.spec.ts` |
| The proxy is private by default | binds to 127.0.0.1; `PROXY_API_KEY` is required on every model route when set | `tests/unit/server.spec.ts` |
| An abandoned request stops costing tokens | the Bedrock call is aborted when the client disconnects or `MANTLE_TIMEOUT_MS` passes | `src/bedrock.ts` |

## Design decisions

- **Postgres is truth, Neo4j is a projection.** The graph can be dropped and rebuilt at any time; ingestion never waits for it.
- **Retrieval is deliberately plain.** Embed, vector search, hydrate. No ranking heuristics and no LLM, so ranking changes are measured against a fixed baseline (`evaluation/`, Recall@k, MRR, NDCG).
- **Rule-based extractors, versioned.** Deterministic output is what makes replay possible. Every fact records its extractor name and version, so changing an extractor is visible rather than silent.
- **Memory is appended, never prepended,** to the system prompt, so the agent's cached prompt prefix survives.
- **No hidden database logic.** Behaviour lives in TypeScript and versioned SQL migrations, not in stored procedures.

What was wrong before these guarantees held, and why each fix was chosen, is in **[docs/DESIGN_REVIEW.md](docs/DESIGN_REVIEW.md)**.

## Run it

Requires Node 20+, PostgreSQL 14+, Neo4j 5 (for retrieval) and a Bedrock API key.

```bash
cp .env.example .env               # DATABASE_URL, NEO4J_*, BEDROCK_MANTLE_API_KEY, AWS_REGION
npm ci
npm run migrate                    # creates evidence, knowledge, knowledge_support, execution_traces

npm run ingest -- session.md       # evidence → knowledge → Neo4j projection (nodes, vector index, embeddings)
npm run embeddings:backfill        # only after changing the embedding model or rebuilding Neo4j

MEMORY_RECALL=true npm run dev     # proxy on :3000 with recall turned on
ANTHROPIC_BASE_URL=http://localhost:3000 claude
```

| Setting | Default | |
|---|---|---|
| `BEDROCK_MANTLE_API_KEY` | (required) | Bedrock API key for the Mantle endpoint |
| `BEDROCK_MODEL_ID` | `zai.glm-5` | `anthropic.*` models are forwarded as-is; others are translated to Mantle's OpenAI API and back |
| `HOST`, `PORT` | `127.0.0.1`, `3000` | set `HOST=0.0.0.0` only together with `PROXY_API_KEY` |
| `PROXY_API_KEY` | (none) | clients send it as `x-api-key` (Claude Code: `ANTHROPIC_API_KEY`) or `Authorization: Bearer` |
| `MANTLE_TIMEOUT_MS` | `300000` | whole-request limit, streams included |
| `DATABASE_URL` | (none) | Postgres; also turns on execution traces (one row per request: routing, recall and Bedrock time) |
| `MEMORY_RECALL` | `false` | `MEMORY_RECALL_TIMEOUT_MS` (400), `MEMORY_RECALL_LIMIT` (8), `MEMORY_RECALL_MIN_SCORE` (0.75), `MEMORY_REPOSITORY` |
| `TELEGRAM_NOTIFY` | `false` | send each finished streamed answer to `TELEGRAM_CHAT_ID` (sends model output to Telegram) |

## Tests

```bash
npm run lint         # type-aware ESLint on all of src/, zero warnings
npm run typecheck    # src/, scripts/ and tests/
npm test             # 44 tests: pipeline on an in-memory PostgreSQL loaded with the real migrations,
                     # Anthropic ⇄ OpenAI translation, SSE, the HTTP API end to end, projection
```

CI also applies the migrations to a real PostgreSQL 16 (twice, to prove they're idempotent) and runs the projection tests against a real Neo4j 5.

## Layout

```
migrations/        versioned schema (evidence, knowledge, support, traces, immutability trigger)
src/pipeline/      canonical JSON, evidence admission, knowledge admission, replay verification
src/extractors/    terminal-output and conversation extractors, typed content readers
src/adapters/      Postgres providers for evidence, knowledge and support
src/embedding/     Bedrock, OpenAI and deterministic mock embedding providers
src/projection/    Neo4j projection: build nodes, vector index and embeddings from Postgres
src/retrieval/     vector retrieval service and CLI
src/memory/        recall: retrieve, format and inject memory into proxied requests
src/mantle/        Anthropic ⇄ OpenAI translation and the SSE reader (pure, tested)
src/bedrock.ts     Mantle transport: timeouts, client-disconnect abort, upstream status pass-through
src/server.ts      Anthropic/OpenAI-compatible HTTP API (createApp), auth, traces
src/tracing.ts     execution traces (DR-002)
src/cli/ingest.ts  conversation export → evidence → knowledge → projection
evaluation/        graded retrieval corpus
docs/              architecture per phase, ADRs, invariants, design review, journal
```

## Status and limitations

Research project, working end to end: ingest, replay-verified knowledge, vector retrieval and recall into live agent requests. Known gaps are listed in the [design review](docs/DESIGN_REVIEW.md#known-limitations): no temporal invalidation of superseded facts, and rule-based extraction. The `docs/architecture` audits describe the codebase as it was during each phase. The general-purpose gateway continued as [aiFlow](https://github.com/Adarshagnihotri0/aiFlow).
