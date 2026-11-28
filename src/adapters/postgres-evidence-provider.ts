/**
 * PostgreSQL evidence provider. Schema: migrations/001_evidence.sql.
 *
 * Evidence is content-addressed: `content_hash` is UNIQUE, and storing evidence that
 * already exists returns the existing row's id instead of creating a duplicate.
 */

import type { Pool } from 'pg';
import type { EvidenceProvider } from '../types/providers';
import type { Evidence } from '../types/knowledge';

interface EvidenceRow {
  id: string;
  type: Evidence['type'];
  repository: string;
  content: unknown;
  content_hash: string;
  timestamp: Date | string;
  provenance: unknown;
}

const SHA256_HEX = /^[a-f0-9]{64}$/;

function rowToEvidence(row: EvidenceRow): Evidence {
  return {
    id: row.id,
    type: row.type,
    repository: row.repository,
    content: typeof row.content === 'string' ? JSON.parse(row.content) : row.content,
    contentHash: row.content_hash.trim(),
    timestamp: new Date(row.timestamp),
    provenance: (typeof row.provenance === 'string' ? JSON.parse(row.provenance) : row.provenance) as Evidence['provenance'],
  };
}

export class PostgresEvidenceProvider implements EvidenceProvider {
  constructor(private pool: Pool) {}

  /** Store evidence idempotently; returns the id of the new or already-existing row. */
  async store(evidence: Omit<Evidence, 'id'>): Promise<string> {
    if (!SHA256_HEX.test(evidence.contentHash)) {
      throw new Error(`Invalid content hash: expected 64 lowercase hex characters`);
    }

    const inserted = await this.pool.query<{ id: string }>(
      `INSERT INTO evidence (type, repository, content, content_hash, provenance, timestamp)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (content_hash) DO NOTHING
       RETURNING id`,
      [
        evidence.type,
        evidence.repository,
        JSON.stringify(evidence.content),
        evidence.contentHash,
        JSON.stringify(evidence.provenance),
        evidence.timestamp,
      ],
    );
    if (inserted.rows[0]) return inserted.rows[0].id;

    // Conflict: the evidence was already stored (possibly by a concurrent writer).
    const existing = await this.pool.query<{ id: string }>('SELECT id FROM evidence WHERE content_hash = $1', [
      evidence.contentHash,
    ]);
    if (!existing.rows[0]) throw new Error('evidence insert conflicted but no existing row was found');
    return existing.rows[0].id;
  }

  async get(id: string): Promise<Evidence | null> {
    const result = await this.pool.query<EvidenceRow>('SELECT * FROM evidence WHERE id = $1', [id]);
    return result.rows[0] ? rowToEvidence(result.rows[0]) : null;
  }

  async query(params: { repository: string; type?: Evidence['type']; since?: Date; limit?: number }): Promise<Evidence[]> {
    const conditions = ['repository = $1'];
    const values: unknown[] = [params.repository];
    if (params.type) {
      values.push(params.type);
      conditions.push(`type = $${values.length}`);
    }
    if (params.since) {
      values.push(params.since);
      conditions.push(`timestamp >= $${values.length}`);
    }
    let sql = `SELECT * FROM evidence WHERE ${conditions.join(' AND ')} ORDER BY timestamp DESC, id`;
    if (params.limit) {
      values.push(params.limit);
      sql += ` LIMIT $${values.length}`;
    }
    const result = await this.pool.query<EvidenceRow>(sql, values);
    return result.rows.map(rowToEvidence);
  }

  async getAll(ids: string[]): Promise<Evidence[]> {
    if (ids.length === 0) return [];
    const unique = [...new Set(ids)];
    const placeholders = unique.map((_id, index) => `$${index + 1}`).join(', ');
    const result = await this.pool.query<EvidenceRow>(`SELECT * FROM evidence WHERE id IN (${placeholders})`, unique);
    return result.rows.map(rowToEvidence);
  }

  async exists(contentHash: string): Promise<boolean> {
    const result = await this.pool.query<{ found: boolean }>(
      'SELECT EXISTS (SELECT 1 FROM evidence WHERE content_hash = $1) AS found',
      [contentHash],
    );
    return result.rows[0]?.found === true;
  }

  async getStats(repository?: string): Promise<{ totalCount: number; byType: Record<string, number> }> {
    const result = repository
      ? await this.pool.query<{ type: string; count: string }>(
          'SELECT type, COUNT(*) AS count FROM evidence WHERE repository = $1 GROUP BY type',
          [repository],
        )
      : await this.pool.query<{ type: string; count: string }>('SELECT type, COUNT(*) AS count FROM evidence GROUP BY type');
    const byType: Record<string, number> = {};
    let totalCount = 0;
    for (const row of result.rows) {
      byType[row.type] = Number(row.count);
      totalCount += Number(row.count);
    }
    return { totalCount, byType };
  }

  /**
   * Delete evidence older than `days` that no knowledge relies on. Evidence that supports
   * knowledge is kept: deleting it would break provenance and replay.
   */
  async pruneOlderThan(days: number): Promise<number> {
    const result = await this.pool.query(
      `DELETE FROM evidence e
       WHERE e.timestamp < NOW() - INTERVAL '1 day' * $1
         AND NOT EXISTS (SELECT 1 FROM knowledge_support s WHERE s.evidence_id = e.id)
         AND NOT EXISTS (SELECT 1 FROM knowledge k WHERE k.evidence_id = e.id)`,
      [days],
    );
    return result.rowCount ?? 0;
  }
}
