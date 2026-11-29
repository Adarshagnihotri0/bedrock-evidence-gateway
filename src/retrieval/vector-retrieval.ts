/**
 * Vector retrieval: query → embed → Neo4j vector search → hydrate from Postgres.
 *
 * Neo4j holds only a projection (knowledge hash + embedding). Every returned fact is
 * re-read from Postgres, the source of truth, together with its supporting evidence, so a
 * stale or partially rebuilt index can rank results but never invent or alter them.
 * No ranking heuristics and no LLM: changes to ranking are measured against this baseline.
 */

import { Driver, int } from 'neo4j-driver';
import type { Pool } from 'pg';
import type { RetrievedKnowledge, RetrievalOptions, RetrievalService } from './types';

export const KNOWLEDGE_VECTOR_INDEX = 'knowledge_embeddings';

/** Over-fetch from the index when filtering by repository, since filtering happens after search. */
const REPOSITORY_OVERFETCH = 4;

interface HydratedRow {
  hash: string;
  subject: string;
  predicate: string;
  object: string;
  confidence: number | string | null;
  evidence_ids: string[];
  repositories: string[];
  last_seen: Date | string | null;
}

export class VectorRetrievalService implements RetrievalService {
  constructor(
    private readonly neo4j: Driver,
    private readonly pg: Pool,
    private readonly embedFn: (text: string) => Promise<number[]>,
    /** Only match vectors made by this model, so a query is never compared with another model's vectors. */
    private readonly embeddingModel?: string,
  ) {}

  async retrieve(query: string, options: RetrievalOptions = {}): Promise<RetrievedKnowledge[]> {
    const limit = options.limit ?? 10;
    const searchLimit = options.repository ? limit * REPOSITORY_OVERFETCH : limit;
    const embedding = await this.embedFn(query);

    const session = this.neo4j.session();
    let hits: Array<{ hash: string; score: number }>;
    try {
      const result = await session.run(
        `CALL db.index.vector.queryNodes($indexName, $limit, $embedding)
         YIELD node, score
         WHERE $model IS NULL OR node.embedding_model = $model
         RETURN node.id AS hash, score`,
        { indexName: KNOWLEDGE_VECTOR_INDEX, embedding, limit: int(searchLimit), model: this.embeddingModel ?? null },
      );
      hits = result.records.map((record) => ({ hash: record.get('hash') as string, score: record.get('score') as number }));
    } finally {
      await session.close();
    }
    if (options.minScore !== undefined) hits = hits.filter((hit) => hit.score >= (options.minScore ?? 0));
    if (hits.length === 0) return [];

    const { rows } = await this.pg.query<HydratedRow>(
      `SELECT k.hash, k.subject, k.predicate, k.object, k.confidence,
              ARRAY_AGG(e.id ORDER BY e.timestamp DESC, e.id) AS evidence_ids,
              ARRAY_AGG(DISTINCT e.repository) AS repositories,
              MAX(e.timestamp) AS last_seen
       FROM knowledge k
       JOIN knowledge_support s ON s.knowledge_id = k.id
       JOIN evidence e ON e.id = s.evidence_id
       WHERE k.hash = ANY($1)
       GROUP BY k.id`,
      [hits.map((hit) => hit.hash)],
    );

    const scores = new Map(hits.map((hit) => [hit.hash, hit.score]));
    return rows
      .map((row) => ({ ...row, hash: row.hash.trim() }))
      .filter((row) => !options.repository || row.repositories.includes(options.repository))
      .map(
        (row): RetrievedKnowledge => ({
          id: row.hash,
          score: scores.get(row.hash) ?? 0,
          subject: row.subject,
          predicate: row.predicate,
          object: row.object,
          confidence: row.confidence === null ? 0 : Number(row.confidence),
          evidenceIds: row.evidence_ids,
          provenance: {
            hash: row.hash,
            repository: options.repository,
            lastSeen: row.last_seen ? new Date(row.last_seen) : undefined,
          },
        }),
      )
      // Score descending; equal scores ordered by hash so results are reproducible.
      .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .slice(0, limit);
  }
}
