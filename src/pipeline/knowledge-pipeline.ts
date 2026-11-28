/**
 * Knowledge Admission Pipeline
 * 
 * Architecture:
 * - Uses KnowledgeHasher as single source of truth (K11)
 * - Many-to-one: Multiple evidence support single knowledge via knowledge_support
 * - Transactional: Knowledge + Support inserted atomically (K6, K12)
 * - DB-backed deduplication (UNIQUE(hash))
 * - First-writer-wins concurrent admission (K13)
 * 
 * Confidence Semantics:
 * - knowledge.confidence: Canonical confidence (aggregate across all evidence)
 * - knowledge_support.confidence: Per-extraction confidence from THIS evidence
 * - K14: Confidence nullable pending Phase 3 aggregation
 */

import type { NewKnowledge } from '../types/knowledge-extraction';
import { KnowledgeType } from '../types/common';
import type { PostgresKnowledgeProvider } from '../adapters/postgres-knowledge-provider';
import type { KnowledgeSupportProvider } from '../adapters/knowledge-support-provider';
import { KnowledgeHasher } from './knowledge-hasher';
import { KnowledgeSorter } from './knowledge-sorter';

/** Result of admitting one knowledge item. */
export interface KnowledgeAdmissionResult {
  knowledgeId: string;
  knowledgeHash: string;
  /** True when this call created the knowledge row. */
  isNew: boolean;
  /** True when this call linked the evidence to the knowledge. */
  supportAdded: boolean;
  /** Total evidence records supporting this knowledge after the call. */
  supportCount: number;
}

/**
 * Pipeline errors
 */
export class KnowledgeValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'KnowledgeValidationError';
  }
}

/**
 * Validate knowledge before admission
 */
export function validateKnowledge(knowledge: NewKnowledge): void {
  // Evidence ID required
  if (!knowledge.evidenceId) {
    throw new KnowledgeValidationError('knowledge must reference evidence');
  }
  
  // Type must be valid
  const validTypes: KnowledgeType[] = ['fact', 'relationship', 'inference'];
  if (!validTypes.includes(knowledge.type)) {
    throw new KnowledgeValidationError(`invalid knowledge type: ${knowledge.type}`);
  }
  
  // Subject/Predicate/Object must be non-empty strings
  if (!knowledge.subject || typeof knowledge.subject !== 'string') {
    throw new KnowledgeValidationError('subject must be non-empty string');
  }
  if (!knowledge.predicate || typeof knowledge.predicate !== 'string') {
    throw new KnowledgeValidationError('predicate must be non-empty string');
  }
  if (!knowledge.object || typeof knowledge.object !== 'string') {
    throw new KnowledgeValidationError('object must be non-empty string');
  }
  
  // Confidence must be in [0, 1]
  if (knowledge.confidence < 0 || knowledge.confidence > 1) {
    throw new KnowledgeValidationError(`confidence must be in [0, 1], got ${knowledge.confidence}`);
  }
  
  // Confidence must be deterministic (no NaN, Infinity)
  if (!Number.isFinite(knowledge.confidence)) {
    throw new KnowledgeValidationError('confidence must be finite number');
  }
}

/**
 * Admits knowledge: validate → hash → insert-or-get → link supporting evidence.
 *
 * Knowledge row and support record are written in one transaction (K6, K12). Duplicate
 * knowledge from new evidence gains a support record instead of being discarded, so
 * provenance accumulates; re-admitting the same (knowledge, evidence) pair is a no-op.
 */
export class KnowledgeAdmissionPipeline {
  constructor(
    private readonly provider: PostgresKnowledgeProvider,
    private readonly supportProvider: KnowledgeSupportProvider,
  ) {}

  async process(knowledge: NewKnowledge): Promise<KnowledgeAdmissionResult> {
    validateKnowledge(knowledge);
    if (knowledge.extractorVersion === undefined || knowledge.extractorVersion === null) {
      throw new KnowledgeValidationError('extractorVersion is required');
    }
    const knowledgeHash = KnowledgeHasher.hash(knowledge);

    const client = await this.provider.getClient();
    try {
      await client.query('BEGIN');
      const { id: knowledgeId, isNew } = await this.provider.insertOrGet(knowledge, knowledgeHash, client);
      const alreadySupported = !isNew && (await this.supportProvider.hasSupport(knowledgeId, knowledge.evidenceId, client));
      if (!alreadySupported) {
        await this.supportProvider.addSupport(
          {
            knowledgeId,
            evidenceId: knowledge.evidenceId,
            confidence: knowledge.confidence,
            extractorName: knowledge.extractorName,
            extractorVersion: knowledge.extractorVersion,
          },
          client,
        );
      }
      const supportCount = await this.supportProvider.getSupportCount(knowledgeId, client);
      await client.query('COMMIT');
      return { knowledgeId, knowledgeHash, isNew, supportAdded: !alreadySupported, supportCount };
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  /** Admit items in identity order so batch results are deterministic. */
  async processBatch(knowledgeItems: NewKnowledge[]): Promise<KnowledgeAdmissionResult[]> {
    const results: KnowledgeAdmissionResult[] = [];
    for (const knowledge of KnowledgeSorter.sortByIdentity(knowledgeItems)) {
      results.push(await this.process(knowledge));
    }
    return results;
  }
}
