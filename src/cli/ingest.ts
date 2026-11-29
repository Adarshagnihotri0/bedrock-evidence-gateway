#!/usr/bin/env ts-node
/* eslint-disable no-console -- command-line tool: output goes to the terminal */
/**
 * Ingest a Claude Code conversation export: every turn becomes evidence, facts are extracted
 * into Postgres, then the Neo4j projection (nodes + embeddings) is brought up to date.
 *
 *   npm run ingest -- <conversation.md> [--repository <id>] [--no-project]
 *
 * The repository ID scopes the evidence (and later recall, via MEMORY_REPOSITORY). It defaults to
 * MEMORY_REPOSITORY, then the name of the git repository you run this in.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { hostname, userInfo } from 'node:os';
import { basename } from 'node:path';
import { KnowledgeSupportProvider } from '../adapters/knowledge-support-provider';
import { PostgresEvidenceProvider } from '../adapters/postgres-evidence-provider';
import { PostgresKnowledgeProvider } from '../adapters/postgres-knowledge-provider';
import { BedrockEmbeddingProvider } from '../embedding/bedrock-provider';
import { FullPipeline } from '../pipeline/full-pipeline';
import { projectKnowledge } from '../projection/project';
import { neo4jFromEnv, postgresFromEnv } from '../stores';

export interface ConversationTurn {
  role: 'user' | 'assistant';
  content: string;
}

export interface ParsedConversation {
  title: string;
  turns: ConversationTurn[];
}

const HEADINGS: [RegExp, ConversationTurn['role']][] = [
  [/^(?:##\s*User|\*\*User\*\*)/, 'user'],
  [/^(?:##\s*Assistant|\*\*Assistant\*\*)/, 'assistant'],
];

/** Parse a Claude Code markdown export: `## User` / `## Assistant` (or bold) headings start turns. */
export function parseConversation(markdown: string): ParsedConversation {
  const title = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() ?? 'Untitled conversation';
  const turns: ConversationTurn[] = [];
  let role: ConversationTurn['role'] | null = null;
  let lines: string[] = [];
  const flush = (): void => {
    const content = lines.join('\n').trim();
    if (role && content) turns.push({ role, content });
  };
  for (const line of markdown.split('\n')) {
    const heading = HEADINGS.find(([re]) => re.test(line));
    if (heading) {
      flush();
      role = heading[1];
      lines = [];
    } else if (role) {
      lines.push(line);
    }
  }
  flush();
  return { title, turns };
}

function git(...args: string[]): string | null {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
}

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const file = args.find((a, i) => !a.startsWith('--') && args[i - 1] !== '--repository');
  if (!file) {
    console.error('usage: npm run ingest -- <conversation.md> [--repository <id>] [--no-project]');
    process.exit(2);
  }
  const top = git('rev-parse', '--show-toplevel');
  const repositoryId = flag(args, '--repository') ?? process.env.MEMORY_REPOSITORY ?? (top ? basename(top) : basename(process.cwd()));

  const conversation = parseConversation(readFileSync(file, 'utf8'));
  if (conversation.turns.length === 0) {
    console.error(`no "## User" / "## Assistant" turns found in ${file}`);
    process.exit(1);
  }
  console.log(`"${conversation.title}": ${conversation.turns.length} turns, repository ${repositoryId}`);

  const pg = postgresFromEnv();
  const sessionId = `ingest-${Date.now()}`;
  const pipeline = new FullPipeline({
    evidenceProvider: new PostgresEvidenceProvider(pg),
    knowledgeProvider: new PostgresKnowledgeProvider(pg),
    knowledgeSupportProvider: new KnowledgeSupportProvider(pg),
    getRepositoryContext: () =>
      Promise.resolve({
        repositoryId,
        name: repositoryId,
        branch: git('rev-parse', '--abbrev-ref', 'HEAD') ?? 'unknown',
        commit: git('rev-parse', 'HEAD') ?? 'unknown',
        path: process.cwd(),
        gitStatus: { isClean: git('status', '--porcelain') === null, aheadBehind: { ahead: 0, behind: 0 }, uncommittedFiles: 0 },
      }),
    getSessionContext: () =>
      Promise.resolve({
        sessionId,
        userId: userInfo().username,
        pid: process.pid,
        cwd: process.cwd(),
        hostname: hostname(),
        platform: process.platform,
        arch: process.arch,
        runtime: `node ${process.version}`,
        agent: 'bedrock-proxy-cli',
        tool: 'ingest',
      }),
  });

  try {
    let admitted = 0;
    let facts = 0;
    let newFacts = 0;
    for (const [index, turn] of conversation.turns.entries()) {
      const result = await pipeline.process({
        type: 'user_conversation',
        content: { role: turn.role, message: turn.content, turnIndex: index, conversationId: conversation.title, conversationTitle: conversation.title },
        metadata: { source: 'claude-code-export', file, line: index },
      });
      if (result.evidenceId) admitted += 1;
      facts += result.knowledgeCount;
      newFacts += result.newKnowledgeCount;
    }
    console.log(`evidence: ${admitted} admitted, ${conversation.turns.length - admitted} skipped by policy`);
    console.log(`knowledge: ${facts} extracted, ${newFacts} new`);

    if (args.includes('--no-project')) return;
    const driver = neo4jFromEnv();
    try {
      const report = await projectKnowledge(pg, driver, new BedrockEmbeddingProvider());
      console.log(`projection: ${report.embedded} embedded, ${report.upToDate} already current, ${report.knowledge} facts in total`);
    } finally {
      await driver.close();
    }
  } finally {
    await pg.end();
  }
}

if (require.main === module) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
