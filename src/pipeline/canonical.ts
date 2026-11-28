/**
 * Canonical JSON (RFC-0001) and evidence identity.
 *
 * Canonical form: object keys sorted by UTF-8 byte order at every depth, array order kept,
 * no whitespace, numbers in ECMA-262 shortest form. Values with no JSON meaning
 * (undefined, NaN, ±Infinity, functions, symbols, bigint) are rejected rather than coerced,
 * because silent coercion would let two different inputs share one hash.
 */

import { createHash } from 'crypto';
import type { EvidenceType } from '../types/knowledge';

export class CanonicalizationError extends Error {
  constructor(path: string, reason: string) {
    super(`cannot canonicalize ${path}: ${reason}`);
    this.name = 'CanonicalizationError';
  }
}

function compareUtf8(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

function serialize(value: unknown, path: string): string {
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'string':
      return JSON.stringify(value);
    case 'number':
      if (!Number.isFinite(value)) throw new CanonicalizationError(path, `non-finite number ${value}`);
      return JSON.stringify(Object.is(value, -0) ? 0 : value);
    case 'object': {
      if (Array.isArray(value)) {
        return `[${value.map((item, index) => serialize(item, `${path}[${index}]`)).join(',')}]`;
      }
      const record = value as Record<string, unknown>;
      const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort(compareUtf8);
      return `{${keys.map((key) => `${JSON.stringify(key)}:${serialize(record[key], `${path}.${key}`)}`).join(',')}}`;
    }
    default:
      throw new CanonicalizationError(path, `unsupported type ${typeof value}`);
  }
}

/**
 * Canonical JSON string. Object properties whose value is `undefined` are omitted (as JSON
 * itself does); `undefined` anywhere else is an error.
 */
export function canonicalSerialize(value: unknown): string {
  return serialize(value, '$');
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Identity of a piece of evidence.
 *
 * Repository and type are part of the identity: identical output in two repositories, or
 * the same payload recorded as two kinds of evidence, are different facts about the world
 * and must not collapse into one row owned by whichever was written first.
 */
export function evidenceHash(evidence: { repository: string; type: EvidenceType; content: unknown }): string {
  return sha256Hex(
    canonicalSerialize({ repository: evidence.repository, type: evidence.type, content: evidence.content }),
  );
}
