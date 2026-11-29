import type { Driver } from 'neo4j-driver';
import { parseConversation } from '../../src/cli/ingest';
import type { EmbeddingProvider } from '../../src/embedding/types';
import { factText, projectKnowledge } from '../../src/projection/project';

const rows = [
  { hash: 'h1', subject: 'command:npm test', predicate: 'exit_code', object: '1' },
  { hash: 'h2  ', subject: 'file:src/a.ts', predicate: 'imports', object: 'pg' },
];

function fakeNeo4j(alreadyEmbedded: string[]): { driver: Driver; runs: Array<{ cypher: string; params?: Record<string, unknown> }> } {
  const runs: Array<{ cypher: string; params?: Record<string, unknown> }> = [];
  const session = {
    run: (cypher: string, params?: Record<string, unknown>) => {
      runs.push({ cypher, params });
      const records = cypher.includes('RETURN k.id AS id') ? alreadyEmbedded.map((id) => ({ get: () => id })) : [];
      return Promise.resolve({ records });
    },
    close: () => Promise.resolve(),
  };
  return { driver: { session: () => session } as unknown as Driver, runs };
}

const provider = (dimension = 3): EmbeddingProvider => ({
  name: 'fake',
  model: 'fake-embed-v1',
  dimension: 3,
  embed: (text: string) => Promise.resolve(Array.from({ length: dimension }, (_, i) => text.length + i)),
});

describe('projectKnowledge', () => {
  const pg = { query: () => Promise.resolve({ rows }) } as never;

  it('creates missing nodes with MERGE and embeds only facts without a current embedding', async () => {
    const { driver, runs } = fakeNeo4j(['h1']);
    const report = await projectKnowledge(pg, driver, provider());
    expect(report).toEqual({ knowledge: 2, upToDate: 1, embedded: 1 });

    expect(runs[0].cypher).toContain('CREATE VECTOR INDEX knowledge_embeddings IF NOT EXISTS');
    const write = runs.find((r) => r.cypher.includes('MERGE (k:Knowledge {id: item.id})'));
    expect(write?.params).toMatchObject({ model: 'fake-embed-v1', items: [{ id: 'h2' }] });
  });

  it('refuses vectors of the wrong dimension', async () => {
    const { driver } = fakeNeo4j([]);
    await expect(projectKnowledge(pg, driver, provider(5))).rejects.toThrow(/dimension mismatch/);
  });

  it('embeds facts as plain text', () => {
    expect(factText(rows[0])).toBe('command:npm test exit_code 1');
  });
});

describe('parseConversation', () => {
  it('splits a Claude Code export into turns', () => {
    const parsed = parseConversation('# Fix the build\n\n## User\nWhy does it fail?\n\n## Assistant\nA missing import.\n\n**User**\nThanks\n');
    expect(parsed).toEqual({
      title: 'Fix the build',
      turns: [
        { role: 'user', content: 'Why does it fail?' },
        { role: 'assistant', content: 'A missing import.' },
        { role: 'user', content: 'Thanks' },
      ],
    });
  });
});
