/**
 * Evidence Admission Pipeline
 * 
 * Complete pipeline from collection to storage with verification at each stage:
 * 
 * Collector → Normalizer → Canonical Serializer → Hasher → Validator → Admission Policy → Provider
 */

import { canonicalSerialize, evidenceHash } from './canonical';
import type { Evidence, EvidenceType } from '../types/knowledge';
import type { EvidenceProvider } from '../types/providers';

/**
 * Stage 1: Collector Output
 * Raw data from different sources (git, terminal, tests, etc.)
 */
export interface CollectorOutput {
  type: EvidenceType;
  content: unknown;
  metadata: {
    source: string;
    command?: string;
    file?: string;
    line?: number;
    duration?: number;
    exitCode?: number;
  };
}

/**
 * Stage 2: Normalized Evidence
 * Content normalized to JSON-compatible format
 */
export interface NormalizedEvidence {
  type: EvidenceType;
  content: unknown; // JSON-compatible
  provenance: {
    source: string;
    command?: string;
    file?: string;
    line?: number;
    duration?: number;
    exitCode?: number;
    timestamp: Date;
    
    // Repository context
    repository: {
      repositoryId: string;
      branch: string;
      commit: string;
      name: string;
      path: string;
      remote?: string;
      gitStatus: {
        isClean: boolean;
        aheadBehind: { ahead: number; behind: number };
        uncommittedFiles: number;
      };
    };
    
    // Session context
    session: {
      sessionId: string;
      userId: string;
      pid: number;
      cwd: string;
      hostname: string;
      platform: string;
      arch: string;
      runtime: string;
      agent: string;
      tool: string;
    };
  };
}

/**
 * Stage 3: Canonical Evidence
 * Content has canonical hash computed
 */
export interface CanonicalEvidence extends NormalizedEvidence {
  contentHash: string; // Canonical SHA-256
}

/**
 * Stage 4: Validated Evidence
 * Passed all validation checks
 */
export interface ValidatedEvidence extends CanonicalEvidence {
  validation: {
    isValid: true;
    checkedAt: Date;
    checks: string[]; // Names of passed checks
  };
}

/**
 * Stage 5: Admitted Evidence
 * Passed admission policy
 */
export interface AdmittedEvidence extends ValidatedEvidence {
  admission: {
    admitted: true;
    policy: string; // Which policy allowed it
    admittedAt: Date;
  };
}

/** Outcome of admitting one collector output. */
export type EvidenceAdmissionResult =
  | { admitted: true; evidenceId: string; contentHash: string; policy: string }
  | { admitted: false; reason: string };

/**
 * Admission policy: which evidence is worth remembering.
 * Passing test runs and diagnostics without errors carry no new information and are
 * rejected; everything else is admitted. Returns the policy name, or null to reject.
 */
export function admissionPolicy(type: EvidenceType, content: unknown): string | null {
  const record = (typeof content === 'object' && content !== null ? content : {}) as Record<string, unknown>;
  switch (type) {
    case 'test_result':
      return typeof record['failed'] === 'number' && record['failed'] > 0 ? 'admit-failed-tests' : null;
    case 'compiler_diagnostic':
      return Array.isArray(record['errors']) && record['errors'].length > 0 ? 'admit-compiler-errors' : null;
    default:
      return 'default-accept';
  }
}

/**
 * Pipeline: collector output → normalize → canonical hash → validate → admission policy → store.
 *
 * Storage is idempotent: the same evidence (same repository, type and content) maps to one
 * row, and admitting it again returns the existing id.
 */
export class EvidenceAdmissionPipeline {
  constructor(
    private provider: EvidenceProvider,
    private getRepositoryContext: () => Promise<NormalizedEvidence['provenance']['repository']>,
    private getSessionContext: () => Promise<NormalizedEvidence['provenance']['session']>,
  ) {}

  async process(collectorOutput: CollectorOutput): Promise<EvidenceAdmissionResult> {
    const normalized = await this.normalize(collectorOutput);
    const canonical = this.canonicalize(normalized);
    const validated = this.validate(canonical);

    const policy = admissionPolicy(validated.type, validated.content);
    if (!policy) return { admitted: false, reason: `${validated.type} carries no failure to remember` };

    const evidenceId = await this.store({
      ...validated,
      admission: { admitted: true, policy, admittedAt: new Date() },
    });
    return { admitted: true, evidenceId, contentHash: validated.contentHash, policy };
  }

  private async normalize(raw: CollectorOutput): Promise<NormalizedEvidence> {
    const [repository, session] = await Promise.all([this.getRepositoryContext(), this.getSessionContext()]);
    return {
      type: raw.type,
      content: normalizeContent(raw.content),
      provenance: {
        source: raw.metadata.source,
        command: raw.metadata.command,
        file: raw.metadata.file,
        line: raw.metadata.line,
        duration: raw.metadata.duration,
        exitCode: raw.metadata.exitCode,
        timestamp: new Date(),
        repository,
        session,
      },
    };
  }

  private canonicalize(normalized: NormalizedEvidence): CanonicalEvidence {
    const contentHash = evidenceHash({
      repository: normalized.provenance.repository.repositoryId,
      type: normalized.type,
      content: normalized.content,
    });
    return { ...normalized, contentHash };
  }

  private validate(canonical: CanonicalEvidence): ValidatedEvidence {
    const checks: string[] = [];
    // canonicalSerialize throws on values JSON cannot represent faithfully.
    canonicalSerialize(canonical.content);
    checks.push('canonical-json');
    if (!canonical.provenance.source) throw new Error('Invalid evidence: missing source in provenance');
    checks.push('provenance-complete');
    if (!canonical.provenance.repository.repositoryId) throw new Error('Invalid evidence: missing repository context');
    checks.push('repository-context');
    if (!canonical.provenance.session.sessionId) throw new Error('Invalid evidence: missing session context');
    checks.push('session-context');
    return { ...canonical, validation: { isValid: true, checkedAt: new Date(), checks } };
  }

  private async store(admitted: AdmittedEvidence): Promise<string> {
    const evidence: Omit<Evidence, 'id'> = {
      type: admitted.type,
      repository: admitted.provenance.repository.repositoryId,
      content: admitted.content,
      contentHash: admitted.contentHash,
      timestamp: admitted.provenance.timestamp,
      provenance: {
        source: admitted.provenance.source,
        command: admitted.provenance.command,
        file: admitted.provenance.file,
        line: admitted.provenance.line,
        branch: admitted.provenance.repository.branch,
        commit: admitted.provenance.repository.commit,
        userId: admitted.provenance.session.userId,
        sessionId: admitted.provenance.session.sessionId,
      },
    };
    return this.provider.store(evidence);
  }
}

/** Convert non-JSON values (Date, Buffer, Error, Map, Set) into tagged JSON objects. */
export function normalizeContent(content: unknown): unknown {
  if (content instanceof Date) return { __type: 'Date', iso: content.toISOString() };
  if (Buffer.isBuffer(content)) return { __type: 'Buffer', base64: content.toString('base64') };
  if (content instanceof Error) {
    return { __type: 'Error', name: content.name, message: content.message, stack: content.stack };
  }
  if (content instanceof Map) {
    return { __type: 'Map', entries: Array.from(content.entries(), ([key, value]) => [normalizeContent(key), normalizeContent(value)]) };
  }
  if (content instanceof Set) return { __type: 'Set', values: Array.from(content.values(), normalizeContent) };
  if (Array.isArray(content)) return content.map(normalizeContent);
  if (typeof content === 'object' && content !== null) {
    const normalized: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(content)) normalized[key] = normalizeContent(value);
    return normalized;
  }
  return content;
}
