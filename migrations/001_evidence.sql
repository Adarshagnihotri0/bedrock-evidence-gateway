-- Evidence layer: immutable, content-addressed records of what happened in a session.
-- content_hash = SHA-256 of canonical({repository, type, content}); see src/pipeline/canonical.ts.

CREATE TABLE IF NOT EXISTS evidence (
  id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  type          TEXT NOT NULL CHECK (type IN (
                  'git_diff', 'git_commit', 'terminal_output', 'build_log', 'test_result',
                  'compiler_diagnostic', 'runtime_error', 'user_conversation',
                  'documentation', 'system_state')),
  repository    TEXT NOT NULL,
  content       JSONB NOT NULL,
  content_hash  CHAR(64) NOT NULL,
  provenance    JSONB NOT NULL,
  timestamp     TIMESTAMPTZ NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT evidence_content_hash_key UNIQUE (content_hash)
);

CREATE INDEX IF NOT EXISTS idx_evidence_repository_time ON evidence (repository, timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_evidence_type ON evidence (type);
