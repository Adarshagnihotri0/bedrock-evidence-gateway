import { recall, recallOptionsFromEnv, type Recaller } from '../../src/memory/recall';
import type { RetrievedKnowledge } from '../../src/retrieval/types';

const fact: RetrievedKnowledge = {
  id: 'h1',
  score: 0.91,
  subject: 'command:npm run build',
  predicate: 'error_type',
  object: 'TypeScript',
  confidence: 0.9,
  evidenceIds: ['e1'],
  provenance: { hash: 'h1', lastSeen: new Date('2026-07-18T10:00:00Z') },
};
const options = { timeoutMs: 50, limit: 5 };
const anthropic = { system: 'You are a coding agent.', messages: [{ role: 'user', content: [{ type: 'text', text: 'Why does the build fail?' }] }] };

describe('memory recall', () => {
  it('appends memory after the existing Anthropic system prompt', async () => {
    const recaller: Recaller = { retrieve: async () => [fact] };
    const result = await recall(anthropic, 'anthropic', recaller, options);
    expect(result.recalled).toBe(1);
    expect(String(result.body['system'])).toMatch(/^You are a coding agent\.\n\n<project_memory>/);
    expect(String(result.body['system'])).toContain('- command:npm run build error type TypeScript (last seen 2026-07-18)');
  });

  it('adds a text block when the system prompt is a block array, preserving cached blocks', async () => {
    const cached = { type: 'text', text: 'Base', cache_control: { type: 'ephemeral' } };
    const result = await recall({ ...anthropic, system: [cached] }, 'anthropic', { retrieve: async () => [fact] }, options);
    const blocks = result.body['system'] as Array<Record<string, unknown>>;
    expect(blocks[0]).toBe(cached);
    expect(blocks).toHaveLength(2);
  });

  it('inserts an OpenAI system message after leading system messages', async () => {
    const body = { messages: [{ role: 'system', content: 'Base' }, { role: 'user', content: 'Why does the build fail?' }] };
    const result = await recall(body, 'openai', { retrieve: async () => [fact] }, options);
    const roles = (result.body['messages'] as Array<{ role: string }>).map((m) => m.role);
    expect(roles).toEqual(['system', 'system', 'user']);
  });

  it('passes the latest user text and options to retrieval', async () => {
    const retrieve = jest.fn(async () => [fact]);
    await recall(anthropic, 'anthropic', { retrieve }, { ...options, repository: 'repo-a', minScore: 0.8 });
    expect(retrieve).toHaveBeenCalledWith('Why does the build fail?', { limit: 5, minScore: 0.8, repository: 'repo-a' });
  });

  it('sends the request unchanged when retrieval is slow, fails or finds nothing', async () => {
    const slow: Recaller = { retrieve: () => new Promise((resolve) => setTimeout(() => resolve([fact]), 500)) };
    const failing: Recaller = { retrieve: async () => { throw new Error('neo4j down'); } };
    const onError = jest.fn();
    expect(await recall(anthropic, 'anthropic', slow, options)).toEqual({ body: anthropic, recalled: 0, skipped: 'timeout' });
    expect(await recall(anthropic, 'anthropic', failing, { ...options, onError })).toEqual({ body: anthropic, recalled: 0, skipped: 'error' });
    expect(onError).toHaveBeenCalled();
    expect(await recall(anthropic, 'anthropic', { retrieve: async () => [] }, options)).toMatchObject({ body: anthropic, skipped: 'no-results' });
    expect(await recall({ messages: [] }, 'anthropic', slow, options)).toMatchObject({ skipped: 'no-query' });
  });

  it('is off unless MEMORY_RECALL=true, with safe defaults', () => {
    expect(recallOptionsFromEnv({})).toBeNull();
    expect(recallOptionsFromEnv({ MEMORY_RECALL: 'true', MEMORY_RECALL_TIMEOUT_MS: 'abc' })).toMatchObject({ timeoutMs: 400, limit: 8, minScore: 0.75 });
  });
});
