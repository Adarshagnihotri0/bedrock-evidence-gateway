/**
 * Connections to the two stores, configured only from the environment:
 *   DATABASE_URL                         Postgres, the source of truth
 *   NEO4J_URI, NEO4J_USER, NEO4J_PASSWORD Neo4j, the rebuildable vector projection
 */

import neo4j, { type Driver } from 'neo4j-driver';
import { Pool } from 'pg';
import 'dotenv/config';

export function postgresFromEnv(env: NodeJS.ProcessEnv = process.env, max = 5): Pool {
  if (!env.DATABASE_URL) throw new Error('DATABASE_URL is not set (see .env.example)');
  return new Pool({ connectionString: env.DATABASE_URL, max });
}

export function neo4jFromEnv(env: NodeJS.ProcessEnv = process.env): Driver {
  if (!env.NEO4J_PASSWORD) throw new Error('NEO4J_PASSWORD is not set (see .env.example)');
  return neo4j.driver(env.NEO4J_URI ?? 'bolt://localhost:7687', neo4j.auth.basic(env.NEO4J_USER ?? 'neo4j', env.NEO4J_PASSWORD));
}
