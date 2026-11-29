/**
 * Production recaller: Bedrock embeddings + Neo4j vector index + Postgres hydration.
 * Built lazily on first use so the proxy starts even when the memory stores are down.
 */

import neo4j from 'neo4j-driver';
import { Pool } from 'pg';
import { BedrockEmbeddingProvider } from '../embedding/bedrock-provider';
import { VectorRetrievalService } from '../retrieval/vector-retrieval';
import type { Recaller } from './recall';

let instance: Recaller | undefined;

export function getRecaller(env: NodeJS.ProcessEnv = process.env): Recaller {
  if (instance) return instance;
  const driver = neo4j.driver(
    env.NEO4J_URI ?? 'bolt://localhost:7687',
    neo4j.auth.basic(env.NEO4J_USER ?? 'neo4j', env.NEO4J_PASSWORD ?? ''),
  );
  const pool = new Pool({ connectionString: env.DATABASE_URL, max: 4 });
  const embeddings = new BedrockEmbeddingProvider();
  instance = new VectorRetrievalService(driver, pool, (text) => embeddings.embed(text), embeddings.model);
  return instance;
}
