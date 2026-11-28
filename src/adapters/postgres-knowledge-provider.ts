// Phase 2: PostgreSQL Knowledge Provider
// Purpose: Store and query extracted knowledge

import { Pool, PoolClient } from 'pg';
import type { Knowledge, NewKnowledge, KnowledgeFilters, KnowledgeStats } from '../types/knowledge-extraction';
import type { KnowledgeType } from '../types/common';

interface KnowledgeRow {
  id: string;
  hash: string;
  evidence_id: string;
  type: KnowledgeType;
  subject: string;
  predicate: string;
  object: string;
  confidence: number | string;
  context: Record<string, unknown> | null;
  extractor_name: string | null;
  extractor_version: number;
  created_at: Date;
}

function rowToKnowledge(row: KnowledgeRow): Knowledge {
  return {
    id: row.id,
    hash: row.hash.trim(),
    evidenceId: row.evidence_id,
    type: row.type,
    subject: row.subject,
    predicate: row.predicate,
    object: row.object,
    confidence: Number(row.confidence),
    context: row.context ?? {},
    extractorName: row.extractor_name ?? undefined,
    extractorVersion: row.extractor_version,
    createdAt: row.created_at,
  };
}

export class PostgresKnowledgeProvider {
  constructor(private pool: Pool) {}
  
  /**
   * Get a database client for transactions
   */
  async getClient(): Promise<PoolClient> {
    return this.pool.connect();
  }
  
  /**
   * Insert knowledge, or return the existing row with the same identity hash.
   *
   * Uses INSERT ... ON CONFLICT DO NOTHING so a concurrent writer never raises a unique
   * violation: a violation would abort the surrounding transaction and make any recovery
   * query fail. First writer wins (K13); later writers get the winner's id.
   */
  async insertOrGet(
    knowledge: NewKnowledge,
    hash: string,
    client?: PoolClient,
  ): Promise<{ id: string; isNew: boolean }> {
    if (!/^[a-f0-9]{64}$/.test(hash)) throw new Error('knowledge hash must be 64 lowercase hex characters');
    const executor = client ?? this.pool;

    const found = await executor.query<{ id: string }>('SELECT id FROM knowledge WHERE hash = $1', [hash]);
    if (found.rows[0]) return { id: found.rows[0].id, isNew: false };

    const inserted = await executor.query<{ id: string }>(
      `INSERT INTO knowledge (
         evidence_id, type, subject, predicate, object, confidence, context, hash,
         extractor_name, extractor_version
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT (hash) DO NOTHING
       RETURNING id`,
      [
        knowledge.evidenceId,
        knowledge.type,
        knowledge.subject,
        knowledge.predicate,
        knowledge.object,
        knowledge.confidence,
        knowledge.context ?? {},
        hash,
        knowledge.extractorName ?? null,
        knowledge.extractorVersion ?? 1,
      ],
    );
    if (inserted.rows[0]) return { id: inserted.rows[0].id, isNew: true };

    // Lost a race with a concurrent writer between the lookup and the insert.
    const winner = await executor.query<{ id: string }>('SELECT id FROM knowledge WHERE hash = $1', [hash]);
    if (!winner.rows[0]) throw new Error('knowledge insert conflicted but no existing row was found');
    return { id: winner.rows[0].id, isNew: false };
  }

  /** Knowledge id for an identity hash, or null. */
  async findByHash(hash: string): Promise<string | null> {
    const { rows } = await this.pool.query<{ id: string }>('SELECT id FROM knowledge WHERE hash = $1', [hash]);
    return rows[0]?.id ?? null;
  }

  /**
   * Find knowledge by UUID
   */
  async findById(id: string): Promise<Knowledge | null> {
    const { rows } = await this.pool.query<KnowledgeRow>(`
      SELECT * FROM knowledge WHERE id = $1
    `, [id]);
    
    return rows[0] ? rowToKnowledge(rows[0]) : null;
  }
  
  /**
   * Find knowledge by evidence ID
   */
  async findByEvidenceId(evidenceId: string): Promise<Knowledge[]> {
    const { rows } = await this.pool.query<KnowledgeRow>(`
      SELECT * FROM knowledge WHERE evidence_id = $1 ORDER BY created_at
    `, [evidenceId]);
    
    return rows.map(rowToKnowledge);
  }
  
  /**
   * Query knowledge with filters
   */
  async query(filters: KnowledgeFilters): Promise<Knowledge[]> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    let paramCount = 1;
    
    if (filters.type) {
      conditions.push(`type = $${paramCount++}`);
      values.push(filters.type);
    }
    
    if (filters.subject) {
      conditions.push(`subject = $${paramCount++}`);
      values.push(filters.subject);
    }
    
    if (filters.predicate) {
      conditions.push(`predicate = $${paramCount++}`);
      values.push(filters.predicate);
    }
    
    if (filters.object) {
      conditions.push(`object = $${paramCount++}`);
      values.push(filters.object);
    }
    
    if (filters.evidenceId) {
      conditions.push(`evidence_id = $${paramCount++}`);
      values.push(filters.evidenceId);
    }
    
    if (filters.minConfidence !== undefined) {
      conditions.push(`confidence >= $${paramCount++}`);
      values.push(filters.minConfidence);
    }
    
    if (filters.since) {
      conditions.push(`created_at >= $${paramCount++}`);
      values.push(filters.since);
    }
    
    if (filters.until) {
      conditions.push(`created_at <= $${paramCount++}`);
      values.push(filters.until);
    }
    
    const whereClause = conditions.length > 0 
      ? `WHERE ${conditions.join(' AND ')}`
      : '';
    
    const limitClause = filters.limit 
      ? `LIMIT $${paramCount++}`
      : '';
    
    const offsetClause = filters.offset 
      ? `OFFSET $${paramCount++}`
      : '';
    
    if (filters.limit) values.push(filters.limit);
    if (filters.offset) values.push(filters.offset);
    
    const { rows } = await this.pool.query<KnowledgeRow>(`
      SELECT * FROM knowledge
      ${whereClause}
      ORDER BY created_at DESC, id
      ${limitClause}
      ${offsetClause}
    `, values);
    
    return rows.map(rowToKnowledge);
  }
  
  /**
   * Find knowledge by subject
   */
  async findBySubject(subject: string): Promise<Knowledge[]> {
    const { rows } = await this.pool.query<KnowledgeRow>(`
      SELECT * FROM knowledge 
      WHERE subject = $1 
      ORDER BY created_at DESC
    `, [subject]);
    
    return rows.map(rowToKnowledge);
  }
  
  /** Totals across all knowledge. */
  async getStats(): Promise<KnowledgeStats> {
    const totals = await this.pool.query<{ total: string; evidence: string }>(
      'SELECT COUNT(*) AS total, COUNT(DISTINCT evidence_id) AS evidence FROM knowledge_support',
    );
    const knowledgeCount = await this.pool.query<{ count: string }>('SELECT COUNT(*) AS count FROM knowledge');
    const typeBreakdown = await this.pool.query<{ type: KnowledgeType; count: string }>(
      'SELECT type, COUNT(*) AS count FROM knowledge GROUP BY type',
    );
    const byType: Record<KnowledgeType, number> = { fact: 0, relationship: 0, inference: 0 };
    for (const row of typeBreakdown.rows) byType[row.type] = Number(row.count);

    const evidenceWithKnowledge = Number(totals.rows[0]?.evidence ?? 0);
    const supportCount = Number(totals.rows[0]?.total ?? 0);
    return {
      totalCount: Number(knowledgeCount.rows[0]?.count ?? 0),
      evidenceWithKnowledge,
      avgKnowledgePerEvidence: evidenceWithKnowledge ? supportCount / evidenceWithKnowledge : 0,
      byType,
    };
  }
}
