/**
 * Retrieval Types - Query-to-Answer Pipeline
 * 
 * Purpose: Types for knowledge retrieval service
 * Phase: 2A - Read path validation
 */

export interface RetrievedKnowledge {
  id: string;
  score: number;
  subject: string;
  predicate: string;
  object: string;
  confidence: number;
  evidenceIds: string[];
  provenance: {
    repository?: string;
    createdAt?: Date;
    traceId?: string;
    hash?: string;  // Stable identifier for benchmarking
    /** Most recent timestamp among supporting evidence: lets callers prefer fresh facts. */
    lastSeen?: Date;
  };
}

export interface RetrievalOptions {
  limit?: number;
  /** Only return knowledge supported by evidence from this repository. */
  repository?: string;
  /** Drop hits whose similarity score is below this value (0..1). */
  minScore?: number;
}

export interface RetrievalService {
  retrieve(query: string, options?: RetrievalOptions): Promise<RetrievedKnowledge[]>;
}
