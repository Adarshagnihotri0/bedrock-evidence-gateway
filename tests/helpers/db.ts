/**
 * In-memory PostgreSQL (pg-mem) loaded with the real migrations, for tests that need SQL
 * semantics (unique constraints, ON CONFLICT, joins) without a database server.
 * 004_evidence_immutability.sql uses PL/pgSQL, which pg-mem cannot run; it is skipped here.
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import path from 'path';
import { DataType, newDb } from 'pg-mem';
import type { Pool } from 'pg';

const MIGRATIONS = ['001_evidence.sql', '002_knowledge.sql'];

export function createTestPool(): Pool {
  const db = newDb();
  db.public.registerFunction({ name: 'gen_random_uuid', returns: DataType.uuid, implementation: randomUUID, impure: true });
  for (const file of MIGRATIONS) {
    db.public.none(readFileSync(path.join(__dirname, '..', '..', 'migrations', file), 'utf8'));
  }
  const { Pool: MemPool } = db.adapters.createPg() as { Pool: new () => Pool };
  return new MemPool();
}
