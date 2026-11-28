-- Knowledge layer: (type, subject, predicate, object) facts with a deterministic identity hash.
-- hash = SHA-256 of the canonical identity; see src/pipeline/knowledge-hasher.ts.
-- knowledge.evidence_id is the first evidence that produced the fact; every supporting
-- evidence (including the first) is recorded in knowledge_support.

CREATE TABLE IF NOT EXISTS knowledge (
  id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  hash               CHAR(64) NOT NULL,
  evidence_id        UUID NOT NULL REFERENCES evidence (id),
  type               TEXT NOT NULL CHECK (type IN ('fact', 'relationship', 'inference')),
  subject            TEXT NOT NULL,
  predicate          TEXT NOT NULL,
  object             TEXT NOT NULL,
  confidence         DOUBLE PRECISION CHECK (confidence >= 0 AND confidence <= 1),
  context            JSONB NOT NULL DEFAULT '{}',
  extractor_name     TEXT,
  extractor_version  INTEGER NOT NULL DEFAULT 1,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT knowledge_hash_key UNIQUE (hash)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_subject ON knowledge (subject);
CREATE INDEX IF NOT EXISTS idx_knowledge_evidence ON knowledge (evidence_id);

CREATE TABLE IF NOT EXISTS knowledge_support (
  knowledge_id       UUID NOT NULL REFERENCES knowledge (id) ON DELETE CASCADE,
  evidence_id        UUID NOT NULL REFERENCES evidence (id),
  confidence         DOUBLE PRECISION NOT NULL CHECK (confidence >= 0 AND confidence <= 1),
  extractor_name     TEXT,
  extractor_version  INTEGER NOT NULL,
  extracted_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (knowledge_id, evidence_id)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_support_evidence ON knowledge_support (evidence_id);
