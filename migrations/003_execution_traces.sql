-- Append-only latency trace of every proxied LLM request (written fire-and-forget).

CREATE TABLE IF NOT EXISTS execution_traces (
  id               SERIAL PRIMARY KEY,
  trace_id         TEXT UNIQUE NOT NULL,
  route            TEXT NOT NULL,
  routing_ms       INT,
  prompt_build_ms  INT,
  adapter_ms       INT,
  total_ms         INT,
  status           TEXT,
  error_message    TEXT,
  project_root     TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_execution_traces_created_at ON execution_traces (created_at);
