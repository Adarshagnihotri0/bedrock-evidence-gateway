import { ExtractorRegistry } from '../../src/extractors/extractor-registry';
import { ReplayVerifier } from '../../src/pipeline/replay';
import { createTestPool } from '../helpers/db';
import { fullPipeline, providers, terminalRun } from '../helpers/fixtures';

async function setup() {
  const pool = createTestPool();
  const result = await fullPipeline(pool).process(terminalRun('npm run build', 2, 'error TS2304: Cannot find name'));
  const p = providers(pool);
  const verifier = new ReplayVerifier(p.knowledge, p.support, p.evidence, new ExtractorRegistry());
  return { pool, verifier, knowledgeIds: result.knowledgeIds, evidenceId: result.evidenceId as string };
}

describe('replay verification', () => {
  it('reproduces every stored fact from its evidence', async () => {
    const { verifier, knowledgeIds } = await setup();
    for (const id of knowledgeIds) {
      const result = await verifier.verify(id);
      expect(result).toMatchObject({ isValid: true, identityMatch: true, supportRecordCount: 1, reproducedBy: 1 });
    }
  });

  it('fails when evidence content was altered after storage', async () => {
    const { pool, verifier, knowledgeIds, evidenceId } = await setup();
    await pool.query(`UPDATE evidence SET content = '{"command":"npm run build","exitCode":0}' WHERE id = $1`, [evidenceId]);
    const result = await verifier.verify(knowledgeIds[0]);
    expect(result.isValid).toBe(false);
    expect(result.evidence[0]).toMatchObject({ found: true, intact: false, reproduced: false });
  });

  it('fails when the stored fact no longer matches its identity hash', async () => {
    const { pool, verifier, knowledgeIds } = await setup();
    await pool.query(`UPDATE knowledge SET object = 'tampered' WHERE id = $1`, [knowledgeIds[0]]);
    expect(await verifier.verify(knowledgeIds[0])).toMatchObject({ isValid: false, identityMatch: false });
  });

  it('fails when the extractors no longer produce the fact', async () => {
    const { pool } = await setup();
    const p = providers(pool);
    const silent = new ReplayVerifier(p.knowledge, p.support, p.evidence, { extract: () => [] });
    const id = (await pool.query('SELECT id FROM knowledge LIMIT 1')).rows[0].id as string;
    expect(await silent.verify(id)).toMatchObject({ isValid: false, identityMatch: true, reproducedBy: 0 });
  });
});
