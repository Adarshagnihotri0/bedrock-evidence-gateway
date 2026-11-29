/**
 * Build the Neo4j projection that retrieval searches: one (:Knowledge {id: hash}) node per
 * knowledge row in Postgres, carrying its embedding and the model that produced it.
 *
 * Postgres stays the source of truth. This is safe to re-run at any time: nodes are MERGEd by
 * hash, and only nodes without an embedding from `provider.model` are embedded again.
 */

import type { Driver } from 'neo4j-driver';
import type { Pool } from 'pg';
import type { EmbeddingProvider } from '../embedding/types';
import { KNOWLEDGE_VECTOR_INDEX } from '../retrieval/vector-retrieval';

export interface ProjectionReport {
  /** Knowledge rows in Postgres. */
  knowledge: number;
  /** Nodes that already had an embedding from this model. */
  upToDate: number;
  /** Nodes embedded (and created if missing) in this run. */
  embedded: number;
}

interface KnowledgeRow {
  hash: string;
  subject: string;
  predicate: string;
  object: string;
}

/** Text embedded for a fact. Retrieval embeds the user's question the same way: as plain text. */
export function factText(row: Pick<KnowledgeRow, 'subject' | 'predicate' | 'object'>): string {
  return `${row.subject} ${row.predicate} ${row.object}`;
}

export async function projectKnowledge(
  pg: Pick<Pool, 'query'>,
  neo4j: Driver,
  provider: EmbeddingProvider,
  options: { batchSize?: number; onProgress?: (done: number, total: number) => void } = {},
): Promise<ProjectionReport> {
  const batchSize = options.batchSize ?? 100;
  const { rows } = await pg.query<KnowledgeRow>(
    'SELECT hash, subject, predicate, object FROM knowledge WHERE hash IS NOT NULL ORDER BY created_at, hash',
  );
  const session = neo4j.session();
  try {
    await session.run(
      `CREATE VECTOR INDEX ${KNOWLEDGE_VECTOR_INDEX} IF NOT EXISTS
       FOR (k:Knowledge) ON k.embedding
       OPTIONS { indexConfig: { \`vector.dimensions\`: ${Math.trunc(provider.dimension)}, \`vector.similarity_function\`: 'cosine' } }`,
    );

    const existing = await session.run('MATCH (k:Knowledge) WHERE k.embedding_model = $model RETURN k.id AS id', {
      model: provider.model,
    });
    const done = new Set(existing.records.map((r) => String(r.get('id'))));
    const todo = rows.map((r) => ({ ...r, hash: r.hash.trim() })).filter((r) => !done.has(r.hash));

    let embedded = 0;
    for (let i = 0; i < todo.length; i += batchSize) {
      const batch = todo.slice(i, i + batchSize);
      const texts = batch.map(factText);
      const vectors = provider.embedBatch ? await provider.embedBatch(texts) : await Promise.all(texts.map((t) => provider.embed(t)));
      for (const vector of vectors) {
        if (vector.length !== provider.dimension) {
          throw new Error(`embedding dimension mismatch: ${provider.model} returned ${vector.length}, expected ${provider.dimension}`);
        }
      }
      await session.run(
        `UNWIND $items AS item
         MERGE (k:Knowledge {id: item.id})
           ON CREATE SET k.createdAt = datetime()
         SET k.embedding = item.embedding, k.embedding_model = $model,
             k.embedding_dimension = $dimension, k.embedded_at = datetime()`,
        {
          items: batch.map((row, j) => ({ id: row.hash, embedding: vectors[j] })),
          model: provider.model,
          dimension: provider.dimension,
        },
      );
      embedded += batch.length;
      options.onProgress?.(embedded, todo.length);
    }
    return { knowledge: rows.length, upToDate: rows.length - todo.length, embedded };
  } finally {
    await session.close();
  }
}
