import { EvidenceAdmissionPipeline, admissionPolicy } from '../../src/pipeline/admission-pipeline';
import { KnowledgeAdmissionPipeline } from '../../src/pipeline/knowledge-pipeline';
import { createTestPool } from '../helpers/db';
import { conversationTurn, fullPipeline, providers, repositoryContext, sessionContext, terminalRun } from '../helpers/fixtures';

describe('admission policy', () => {
  it('rejects runs that carry no failure and admits everything else', () => {
    expect(admissionPolicy('test_result', { passed: 10, failed: 0 })).toBeNull();
    expect(admissionPolicy('test_result', { passed: 9, failed: 1 })).toBe('admit-failed-tests');
    expect(admissionPolicy('compiler_diagnostic', { errors: [] })).toBeNull();
    expect(admissionPolicy('compiler_diagnostic', { errors: [{ code: 'TS2304' }] })).toBe('admit-compiler-errors');
    expect(admissionPolicy('git_diff', { diff: '+a' })).toBe('default-accept');
  });
});

describe('evidence admission', () => {
  it('stores identical evidence once and returns the same id', async () => {
    const pool = createTestPool();
    const pipeline = new EvidenceAdmissionPipeline(providers(pool).evidence, repositoryContext('repo-a'), sessionContext);
    const first = await pipeline.process(terminalRun('npm test', 1));
    const second = await pipeline.process(terminalRun('npm test', 1));
    expect(first.admitted && second.admitted).toBe(true);
    if (!first.admitted || !second.admitted) return;
    expect(second.evidenceId).toBe(first.evidenceId);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM evidence')).rows[0].n).toBe(1);
  });

  it('keeps the same output from two repositories as two evidence rows', async () => {
    const pool = createTestPool();
    const evidence = providers(pool).evidence;
    const a = await new EvidenceAdmissionPipeline(evidence, repositoryContext('repo-a'), sessionContext).process(terminalRun('npm test', 1));
    const b = await new EvidenceAdmissionPipeline(evidence, repositoryContext('repo-b'), sessionContext).process(terminalRun('npm test', 1));
    if (!a.admitted || !b.admitted) throw new Error('expected both admitted');
    expect(a.evidenceId).not.toBe(b.evidenceId);
    expect((await evidence.get(b.evidenceId))?.repository).toBe('repo-b');
  });

  it('reports rejected evidence instead of storing it', async () => {
    const pool = createTestPool();
    const pipeline = new EvidenceAdmissionPipeline(providers(pool).evidence, repositoryContext('repo-a'), sessionContext);
    const result = await pipeline.process({ type: 'test_result', content: { passed: 3, failed: 0 }, metadata: { source: 'jest' } });
    expect(result.admitted).toBe(false);
    expect((await pool.query('SELECT COUNT(*)::int AS n FROM evidence')).rows[0].n).toBe(0);
  });
});

describe('knowledge admission', () => {
  it('extracts knowledge once and accumulates support from repeated evidence', async () => {
    const pool = createTestPool();
    const run = fullPipeline(pool);
    const first = await run.process(terminalRun('npm run build', 2, 'error TS2304: Cannot find name'));
    expect(first.knowledgeCount).toBeGreaterThan(0);
    expect(first.newKnowledgeCount).toBe(first.knowledgeCount);

    // Same command and outcome in another repository: same facts, new supporting evidence.
    const second = await fullPipeline(pool, 'repo-b').process(terminalRun('npm run build', 2, 'error TS2304: Cannot find name'));
    expect(second.newKnowledgeCount).toBe(0);
    expect(second.knowledgeIds.sort()).toEqual(first.knowledgeIds.sort());

    const supports = await pool.query('SELECT knowledge_id, COUNT(*)::int AS n FROM knowledge_support GROUP BY knowledge_id');
    expect(supports.rows.every((row: { n: number }) => row.n === 2)).toBe(true);
  });

  it('is idempotent for the same knowledge and evidence', async () => {
    const pool = createTestPool();
    await fullPipeline(pool).process(terminalRun('ls', 0));
    const evidenceId = (await pool.query('SELECT id FROM evidence')).rows[0].id as string;
    const p = providers(pool);
    const pipeline = new KnowledgeAdmissionPipeline(p.knowledge, p.support);
    const item = { evidenceId, type: 'fact' as const, subject: 'service:auth', predicate: 'uses', object: 'redis', confidence: 0.9, extractorName: 'test', extractorVersion: 1 };
    expect(await pipeline.process(item)).toMatchObject({ isNew: true, supportAdded: true, supportCount: 1 });
    expect(await pipeline.process(item)).toMatchObject({ isNew: false, supportAdded: false, supportCount: 1 });
  });

  it('lets concurrent admissions of the same fact converge on one row', async () => {
    const pool = createTestPool();
    await fullPipeline(pool).process(terminalRun('make', 0));
    const evidenceId = (await pool.query('SELECT id FROM evidence')).rows[0].id as string;
    const p = providers(pool);
    const pipeline = new KnowledgeAdmissionPipeline(p.knowledge, p.support);
    const item = { evidenceId, type: 'fact' as const, subject: 'service:auth', predicate: 'uses', object: 'redis', confidence: 0.9, extractorName: 'test', extractorVersion: 1 };
    const results = await Promise.all([pipeline.process(item), pipeline.process(item), pipeline.process(item)]);
    expect(new Set(results.map((r) => r.knowledgeId)).size).toBe(1);
    expect((await pool.query("SELECT COUNT(*)::int AS n FROM knowledge WHERE subject = 'service:auth'")).rows[0].n).toBe(1);
  });

  it('keeps facts from different conversations apart', async () => {
    const pool = createTestPool();
    const run = fullPipeline(pool);
    const a = await run.process(conversationTurn('chat-a', 3, 'We decided to use Postgres for the queue'));
    const b = await run.process(conversationTurn('chat-b', 3, 'We decided to use Postgres for the queue'));
    expect(a.knowledgeIds.length).toBeGreaterThan(0);
    expect(b.newKnowledgeCount).toBe(b.knowledgeCount);
    expect(b.knowledgeIds.some((id) => a.knowledgeIds.includes(id))).toBe(false);
  });
});
