import type { Pool } from 'pg';
import { PostgresEvidenceProvider } from '../../src/adapters/postgres-evidence-provider';
import { PostgresKnowledgeProvider } from '../../src/adapters/postgres-knowledge-provider';
import { KnowledgeSupportProvider } from '../../src/adapters/knowledge-support-provider';
import { FullPipeline } from '../../src/pipeline/full-pipeline';
import type { CollectorOutput } from '../../src/pipeline/admission-pipeline';

export function repositoryContext(repositoryId: string) {
  return async () => ({
    repositoryId,
    branch: 'main',
    commit: 'abc123',
    name: repositoryId,
    path: `/work/${repositoryId}`,
    gitStatus: { isClean: true, aheadBehind: { ahead: 0, behind: 0 }, uncommittedFiles: 0 },
  });
}

export const sessionContext = async () => ({
  sessionId: 'session-1',
  userId: 'tester',
  pid: 1,
  cwd: '/work',
  hostname: 'test',
  platform: 'linux',
  arch: 'x64',
  runtime: 'node',
  agent: 'claude-code',
  tool: 'jest',
});

export function providers(pool: Pool) {
  return {
    evidence: new PostgresEvidenceProvider(pool),
    knowledge: new PostgresKnowledgeProvider(pool),
    support: new KnowledgeSupportProvider(pool),
  };
}

export function fullPipeline(pool: Pool, repositoryId = 'repo-a'): FullPipeline {
  const p = providers(pool);
  return new FullPipeline({
    evidenceProvider: p.evidence,
    knowledgeProvider: p.knowledge,
    knowledgeSupportProvider: p.support,
    getRepositoryContext: repositoryContext(repositoryId),
    getSessionContext: sessionContext,
  });
}

export function terminalRun(command: string, exitCode: number, stderr = ''): CollectorOutput {
  return {
    type: 'terminal_output',
    content: { command, exitCode, output: '', stderr },
    metadata: { source: 'terminal', command, exitCode },
  };
}

export function conversationTurn(conversationId: string, turnIndex: number, message: string): CollectorOutput {
  return {
    type: 'user_conversation',
    content: { role: 'user', message, turnIndex, conversationId, conversationTitle: conversationId },
    metadata: { source: 'test' },
  };
}
