/**
 * Replay verification: prove that a stored knowledge fact follows from its evidence.
 *
 * For one knowledge row this checks, without trusting anything derived:
 * 1. identity  — the stored hash equals the hash recomputed from (type, subject, predicate, object);
 * 2. integrity — each supporting evidence row still hashes to its stored content hash;
 * 3. reproduction — running the extractors on that evidence again yields the same knowledge hash.
 *
 * Knowledge is valid when its identity holds and at least one intact evidence reproduces it.
 */

import type { Evidence } from '../types/knowledge';
import type { EvidenceProvider } from '../types/providers';
import type { NewKnowledge } from '../types/knowledge-extraction';
import type { PostgresKnowledgeProvider } from '../adapters/postgres-knowledge-provider';
import type { KnowledgeSupportProvider } from '../adapters/knowledge-support-provider';
import { evidenceHash } from './canonical';
import { KnowledgeHasher } from './knowledge-hasher';

export interface Extractor {
  extract(evidence: Evidence): NewKnowledge[];
}

export interface EvidenceReplay {
  evidenceId: string;
  /** Evidence row exists. */
  found: boolean;
  /** Stored content still hashes to its stored content hash. */
  intact: boolean;
  /** Re-extraction produced the knowledge's identity hash. */
  reproduced: boolean;
}

export interface ReplayVerificationResult {
  knowledgeId: string;
  isValid: boolean;
  identityMatch: boolean;
  supportRecordCount: number;
  reproducedBy: number;
  evidence: EvidenceReplay[];
}

export class ReplayVerifier {
  constructor(
    private readonly knowledge: PostgresKnowledgeProvider,
    private readonly support: KnowledgeSupportProvider,
    private readonly evidence: EvidenceProvider,
    private readonly extractor: Extractor,
  ) {}

  async verify(knowledgeId: string): Promise<ReplayVerificationResult> {
    const stored = await this.knowledge.findById(knowledgeId);
    if (!stored) {
      return { knowledgeId, isValid: false, identityMatch: false, supportRecordCount: 0, reproducedBy: 0, evidence: [] };
    }

    const identityMatch = stored.hash === KnowledgeHasher.hash(stored);
    const supports = await this.support.getSupportingEvidence(knowledgeId);
    const rows = await this.evidence.getAll(supports.map((s) => s.evidenceId));
    const byId = new Map(rows.map((row) => [row.id, row]));

    const evidence: EvidenceReplay[] = supports.map(({ evidenceId }) => {
      const row = byId.get(evidenceId);
      if (!row) return { evidenceId, found: false, intact: false, reproduced: false };
      const intact = evidenceHash(row) === row.contentHash;
      const reproduced = intact && this.extractor.extract(row).some((item) => KnowledgeHasher.hash(item) === stored.hash);
      return { evidenceId, found: true, intact, reproduced };
    });

    const reproducedBy = evidence.filter((e) => e.reproduced).length;
    return {
      knowledgeId,
      isValid: identityMatch && reproducedBy > 0,
      identityMatch,
      supportRecordCount: supports.length,
      reproducedBy,
      evidence,
    };
  }
}
