/* eslint-disable no-console -- command-line tool */
/**
 * Bring the Neo4j projection up to date with Postgres: create any missing (:Knowledge) nodes, the
 * vector index, and embeddings for facts that have none from the current model. Safe to re-run.
 *
 *   npm run embeddings:backfill
 *
 * `npm run ingest` already does this after ingesting; run it on its own after changing the
 * embedding model (BEDROCK_EMBEDDING_MODEL) or rebuilding Neo4j.
 */

import type { Driver } from 'neo4j-driver';
import type { Pool } from 'pg';
import { BedrockEmbeddingProvider } from '../src/embedding/bedrock-provider';
import type { EmbeddingProvider } from '../src/embedding/types';
import { projectKnowledge, type ProjectionReport } from '../src/projection/project';
import { neo4jFromEnv, postgresFromEnv } from '../src/stores';

/** Kept for scripts/test-backfill-properties.ts. */
export function backfillEmbeddings(neo4j: Driver, pg: Pool, provider: EmbeddingProvider, batchSize = 100): Promise<ProjectionReport> {
  return projectKnowledge(pg, neo4j, provider, { batchSize });
}

async function main(): Promise<void> {
  const driver = neo4jFromEnv();
  const pg = postgresFromEnv();
  const provider = new BedrockEmbeddingProvider();
  try {
    const report = await projectKnowledge(pg, driver, provider, {
      onProgress: (done, total) => console.log(`embedded ${done}/${total}`),
    });
    console.log(`${provider.model}: ${report.embedded} embedded, ${report.upToDate} already current, ${report.knowledge} facts`);
  } finally {
    await driver.close();
    await pg.end();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
