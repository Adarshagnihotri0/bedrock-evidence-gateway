# Design review: November 2026

A review of whether the system does what it claims, and the fixes that followed. Each
finding names the claim, what the code actually did, and the change.

## 1. The schema was not in the repository

**Claim:** reproducible memory. **Reality:** `.gitignore` excluded `migrations/`, and the
evidence provider called stored procedures (`insert_evidence`, `evidence_exists`) and views
(`evidence_duplicates`, `knowledge_stats`) that existed only on one development database.
Nobody else could create the database, so nothing was reproducible.

**Fix:** versioned migrations in `migrations/` with a runner (`npm run migrate`, tracked in
`schema_migrations`, one transaction per file). Hidden database logic was replaced by plain
SQL in the providers, so the behaviour is readable in one place and testable.

## 2. Concurrent knowledge admission could not recover

**Claim (K13):** first writer wins; the loser catches the unique violation and attaches
support. **Reality:** in PostgreSQL a failed statement aborts the transaction, so the
recovery `SELECT` inside the same transaction always failed with "current transaction is
aborted". The documented race handling could never succeed.

**Fix:** `INSERT … ON CONFLICT (hash) DO NOTHING RETURNING id`, then read the winner. No
statement fails, so the transaction stays usable. Covered by a test that admits the same
fact concurrently and expects one row.

## 3. Evidence identity ignored repository and type

**Reality:** `content_hash` covered content only and is globally unique. Identical output in
two repositories (`npm test` failing the same way) collapsed into one row owned by whichever
repository wrote first; the second repository's memory silently lost the event.

**Fix:** evidence identity is `SHA-256(canonical({repository, type, content}))`
(`src/pipeline/canonical.ts`). Knowledge identity is unchanged: the same fact seen in two
repositories is one fact with two supporting evidence records.

## 4. Conversation facts merged across conversations

**Reality:** the conversation extractor used subjects like `conversation:3`, so turn 3 of
every conversation shared one identity and their facts merged.

**Fix:** subjects are scoped (`conversation:<id>:turn:<n>`); the extractor version is bumped
to 2 so old and new facts are distinguishable. `go` is no longer matched as a language.

## 5. Replay verification verified nothing

**Claim:** byte-for-byte replay. **Reality:** `verifyReplayDetailed` re-read support records
and then checked that those same records existed. It never looked at evidence or re-ran an
extractor.

**Fix:** `ReplayVerifier` (`src/pipeline/replay.ts`) recomputes the knowledge hash, checks
each supporting evidence row still hashes to its stored hash, and re-runs the extractors to
confirm they produce the fact again. Tests tamper with evidence, with the fact, and with the
extractor, and each is detected.

## 6. Memory never reached the agent

**Claim:** agents get memory without changing anything. **Reality:** retrieval existed only
as a CLI. The proxy mirrored conversations into a separate Graphiti store and never
injected anything into requests.

**Fix:** `MEMORY_RECALL=true` makes the proxy retrieve facts for the latest user message and
append them to the system prompt (`src/memory/recall.ts`). Recall has a time budget (400 ms
by default) and fails open: a slow or broken memory store sends the request unchanged.
Memory is appended after the existing system prompt so the cached prefix stays stable.

## 7. Smaller correctness issues

- Retrieval read `knowledge.evidence_id` as an array, so `evidenceIds` was always empty. It
  now aggregates supporting evidence, reports when a fact was last seen, can filter by
  repository, and breaks score ties by hash so results are reproducible.
- The admission policy skipped the dedup check for some types and admitted passing test runs
  despite documenting the opposite. Passing runs and clean diagnostics are now rejected
  explicitly; storage is idempotent for everything else.
- The full pipeline opened a new connection pool, with a hard-coded database and user, for
  every evidence item. It now reads through the provider it was given.
- Canonical serialization turned `NaN`/`Infinity` into `null`, so different inputs could
  share a hash. They are now rejected.
- The proxy ran a synchronous `afplay` after every response, blocking the event loop, and
  logged request bodies (prompts). Both are gone.
- The project did not compile (`openai` SDK missing). The OpenAI embedding provider now uses
  `fetch` and validates dimensions.

## 8. The projection was never built, and the proxy itself had gaps (second pass)

The memory core was sound after the first pass; the path from it to a live agent was not.

- **Nothing created the Neo4j nodes retrieval searches.** `embeddings:backfill` ran
  `MATCH (k:Knowledge {id}) SET k.embedding = …`, which updates nodes but never creates them.
  On a fresh database the documented flow (ingest → backfill → recall) matched nothing,
  reported success, and recall returned nothing. `src/projection/project.ts` now MERGEs a
  node per Postgres fact, creates the vector index, embeds only what is missing for the
  current model, and reports honest counts. `npm run ingest` runs it at the end.
- **Retrieval could compare vectors from different models.** Nodes record `embedding_model`;
  vector search now filters on it (this closes a limitation listed below in the first pass).
- **Claude Code's system prompt reached the model as JSON.** Claude Code sends `system` as an
  array of text blocks; the translation to Mantle's OpenAI API `JSON.stringify`-ed it, so GLM
  received `[{"type":"text",…}]` as its instructions. Text blocks are now joined.
  `stop_sequences` were dropped and tool errors lost their error flag; both are mapped.
- **An abandoned stream kept costing tokens.** Nothing aborted the Bedrock request when the
  client went away, and there was no timeout. Both now abort it (`MANTLE_TIMEOUT_MS`).
- **The proxy was open to the network.** It listened on every interface with no
  authentication, so anyone on the same network could spend the Bedrock key or read the
  `/memory/history` endpoint. It now binds to 127.0.0.1 and accepts `PROXY_API_KEY`.
- **Execution traces (DR-002) were never recorded.** The middleware, persistence and table
  existed, but nothing mounted the middleware, and `total_ms` was a sum of stages no handler
  recorded, so every trace would have read 0 ms. `src/tracing.ts` records routing, recall and
  Bedrock time against wall-clock total, one row per request, with no prompt text.
- **The legacy "Graphiti" mirror could not work, and was not Graphiti.** It wrote raw
  `:Memory` nodes with a map-valued `metadata` property (which Neo4j rejects, so every save
  failed and was only logged), captured responses from `res.end()` (so streamed answers were
  never stored), and defaulted to the password `test1234`. It is removed; the evidence
  pipeline is the memory path. The real Graphiti integration is
  [openhands-graphiti-memory](https://github.com/Adarshagnihotri0/openhands-graphiti-memory).
- **Every streamed answer went to Telegram whenever a bot token was set.** Notification is
  now opt-in (`TELEGRAM_NOTIFY=true`) and sends the text in a POST body, not a URL.
- **Dead weight.** A Redis "stream cache" wrote every chunk and deleted the key at the end
  with no reader; 14 unreachable modules; ~340 lines of commented-out Converse code; a
  disabled Telegram bot; a dev script `require`d at startup with errors swallowed; three
  unused dependencies. All removed. CLIs and scripts read `DATABASE_URL` / `NEO4J_*` through
  `src/stores.ts` instead of a hard-coded local database user.
- **Strict lint and typecheck now cover everything.** ESLint runs on all of `src/` with zero
  warnings (it covered about half before, with 404 problems in the rest), and `typecheck`
  includes `scripts/` and `tests/`.

## Known limitations

- **No temporal reasoning.** `command:npm test succeeded true` and `… false` are both valid
  facts. Retrieval exposes `lastSeen` so the agent can prefer the recent one, but the store
  does not invalidate superseded facts.
- **Extractors are rule-based** (regex and exit codes). They are deterministic, which replay
  needs, but recall is limited; an LLM extractor would need its output pinned to make replay
  meaningful.
- **`/v1/responses` is partial.** Requests are converted to Chat Completions, and answers
  come back in Chat Completions shape, not as Responses API objects or events.
- **Images are not translated** for non-Anthropic models; image blocks are dropped.
