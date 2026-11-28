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

## Known limitations

- **No temporal reasoning.** `command:npm test succeeded true` and `… false` are both valid
  facts. Retrieval exposes `lastSeen` so the agent can prefer the recent one, but the store
  does not invalidate superseded facts.
- **Extractors are rule-based** (regex and exit codes). They are deterministic, which replay
  needs, but recall is limited; an LLM extractor would need its output pinned to make replay
  meaningful.
- **Embedding model drift.** The query embedding must come from the same model as the
  index. The backfill records the model per node; the recaller does not yet check it.
- **Strict lint covers the memory core** (pipeline, providers, retrieval, recall, embeddings,
  extractors). The older proxy and Graphiti code is not held to it yet.
