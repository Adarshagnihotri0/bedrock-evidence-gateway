/**
 * Full pipeline: collector output → evidence → extracted knowledge.
 *
 * Embeddings and the Neo4j projection are built afterwards from Postgres
 * (scripts/embeddings-backfill.ts), so ingestion never depends on Neo4j being up.
 */

import { EvidenceAdmissionPipeline, type CollectorOutput, type NormalizedEvidence } from './admission-pipeline';
import { ExtractorRegistry } from '../extractors/extractor-registry';
import { KnowledgeAdmissionPipeline } from './knowledge-pipeline';
import type { PostgresKnowledgeProvider } from '../adapters/postgres-knowledge-provider';
import type { KnowledgeSupportProvider } from '../adapters/knowledge-support-provider';
import type { EvidenceProvider } from '../types/providers';

export interface FullPipelineResult {
  /** Null when the admission policy rejected the evidence. */
  evidenceId: string | null;
  skippedReason?: string;
  knowledgeIds: string[];
  knowledgeCount: number;
  newKnowledgeCount: number;
}

export interface FullPipelineConfig {
  evidenceProvider: EvidenceProvider;
  knowledgeProvider: PostgresKnowledgeProvider;
  knowledgeSupportProvider: KnowledgeSupportProvider;
  getRepositoryContext: () => Promise<NormalizedEvidence['provenance']['repository']>;
  getSessionContext: () => Promise<NormalizedEvidence['provenance']['session']>;
  extractorRegistry?: ExtractorRegistry;
}

export class FullPipeline {
  private readonly evidencePipeline: EvidenceAdmissionPipeline;
  private readonly evidenceProvider: EvidenceProvider;
  private readonly extractorRegistry: ExtractorRegistry;
  private readonly knowledgePipeline: KnowledgeAdmissionPipeline;

  constructor(config: FullPipelineConfig) {
    this.evidenceProvider = config.evidenceProvider;
    this.evidencePipeline = new EvidenceAdmissionPipeline(
      config.evidenceProvider,
      config.getRepositoryContext,
      config.getSessionContext,
    );
    this.extractorRegistry = config.extractorRegistry ?? new ExtractorRegistry();
    this.knowledgePipeline = new KnowledgeAdmissionPipeline(config.knowledgeProvider, config.knowledgeSupportProvider);
  }

  async process(collectorOutput: CollectorOutput): Promise<FullPipelineResult> {
    const admission = await this.evidencePipeline.process(collectorOutput);
    if (!admission.admitted) {
      return { evidenceId: null, skippedReason: admission.reason, knowledgeIds: [], knowledgeCount: 0, newKnowledgeCount: 0 };
    }

    // Extract from the stored row, exactly as replay verification will.
    const evidence = await this.evidenceProvider.get(admission.evidenceId);
    if (!evidence) throw new Error(`Failed to load evidence ${admission.evidenceId}`);

    const extracted = this.extractorRegistry.extract(evidence);
    const results = await this.knowledgePipeline.processBatch(
      extracted.map((knowledge) => ({ ...knowledge, evidenceId: evidence.id })),
    );

    return {
      evidenceId: evidence.id,
      knowledgeIds: results.map((r) => r.knowledgeId),
      knowledgeCount: results.length,
      newKnowledgeCount: results.filter((r) => r.isNew).length,
    };
  }
}
