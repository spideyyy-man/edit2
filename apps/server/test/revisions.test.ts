import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, session } from './helpers';
import fs from 'node:fs';
import path from 'node:path';
import type { App } from '../src/app';
import { filmDir, ownedFiles, storeFiles } from '../src/ai/crew/film';
import { completeStage, createProductionRecord, decideStage, enqueueStage, getProduction, getStages, maybeAdvance, type ProductionRow, type StageDef } from '../src/ai/production/engine';

// Revision history (spec §4, M5): every run of a stage is a version; an earlier one can be brought back, and work that
// depended on the current one is reset. Fake stage outcomes; no Claude, no rendering.

let A: App;
let cleanup: () => Promise<void>;
let call: Awaited<ReturnType<typeof session>>['call'];
beforeAll(async () => {
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  ({ call } = await session(A, 'revisions@example.com'));
}, 120_000);
afterAll(() => cleanup());

const KEYS = ['concept', 'script', 'storyboard'];
const PLAN: StageDef[] = KEYS.map((key, i) => ({
  key, title: key[0]!.toUpperCase() + key.slice(1), kind: 'creative', requiresApproval: true, applies: true, dependsOn: i ? [KEYS[i - 1]!] : [],
}));
const stage = async (p: ProductionRow, key: string) => (await getStages(A.ctx, p.id)).find((s) => s.stage_key === key)!;
const finish = async (p: ProductionRow, key: string, outputs: Record<string, unknown>) => {
  const s = await stage(p, key);
  expect(s.status).toBe('PROCESSING');
  await completeStage(A.ctx, A.providers, s.id, { outputs, reasoning: `made ${JSON.stringify(outputs)}` });
};

describe('stage revisions', () => {
  it('lists versions with their approvals, restores an approved one, and resets the work built on the newer one', async () => {
    const r = await call('POST', '/api/projects', { name: 'Revisions', settings: {} });
    const p = await createProductionRecord(A.ctx, { projectId: r.body.id, title: 'T', scenario: 'idea_only', config: {}, inputs: {}, userId: null, stages: PLAN });
    await maybeAdvance(A.ctx, A.providers, p);
    await finish(p, 'concept', { idea: 1 });
    await decideStage(A.ctx, A.providers, p.id, 'concept', 'approved', undefined, null);
    await finish(p, 'script', { lines: 'first draft' });
    await decideStage(A.ctx, A.providers, p.id, 'script', 'approved', undefined, null);
    await finish(p, 'storyboard', { boards: 'from the first draft' });

    // A re-run makes v2 and resets the storyboard that was built on v1.
    expect((await enqueueStage(A.ctx, (await getProduction(A.ctx, p.id))!, 'script')).ok).toBe(true);
    expect((await stage(p, 'storyboard')).status).toBe('NOT_STARTED');
    await finish(p, 'script', { lines: 'second draft' });
    expect((await stage(p, 'script')).status).toBe('AWAITING_APPROVAL');

    const list = (await call('GET', `/api/productions/${p.id}/stages/script/versions`)).body as { current: number; versions: { version: number; approved: boolean; outputs: unknown }[] };
    expect(list.current).toBe(2);
    expect(list.versions.map((v) => [v.version, v.approved])).toEqual([[2, false], [1, true]]);
    expect(list.versions[1]!.outputs).toEqual({ lines: 'first draft' });

    expect((await call('POST', `/api/productions/${p.id}/stages/script/versions/2/restore`)).status).toBe(409); // already current
    expect((await call('POST', `/api/productions/${p.id}/stages/script/versions/9/restore`)).status).toBe(409); // not recorded

    // Restoring the approved v1: it comes back approved as v3, and the chain moves on to the storyboard.
    const restored = await call('POST', `/api/productions/${p.id}/stages/script/versions/1/restore`);
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    const script = await stage(p, 'script');
    expect([script.status, script.version, script.outputs]).toEqual(['APPROVED', 3, { lines: 'first draft' }]);
    expect((await stage(p, 'storyboard')).status).toBe('PROCESSING');
    const events = (await A.ctx.db.query<{ message: string }>('SELECT message FROM production_events WHERE production_id=$1', [p.id])).map((e) => e.message);
    expect(events).toContain('"Script" restored to v1 (now v3).');

    // Not while work that depends on it is running; not on another workspace's production.
    expect((await call('POST', `/api/productions/${p.id}/stages/script/versions/2/restore`)).body.error).toMatch(/Storyboard.*running/);
    const other = await session(A, 'stranger-revisions@example.com');
    expect((await other.call('GET', `/api/productions/${p.id}/stages/script/versions`)).status).toBe(404);
  });

  it('puts a crew stage\'s files back with its version, and refuses when a saved copy is gone', async () => {
    const r = await call('POST', '/api/projects', { name: 'Crew revisions', settings: {} });
    const p = await createProductionRecord(A.ctx, { projectId: r.body.id, title: 'T', scenario: 'idea_only', config: { engine: 'crew' }, inputs: {}, userId: null, stages: [{ ...PLAN[0]!, key: 'visuals' }] });
    const film = filmDir(A.ctx.cfg, p.id);
    const write = (rel: string, text: string) => { fs.mkdirSync(path.dirname(path.join(film, rel)), { recursive: true }); fs.writeFileSync(path.join(film, rel), text); };
    const record = async () => { const files = await ownedFiles(film, 'scene', 0); await storeFiles(film, files); await finish(p, 'visuals', { files }); return files; };
    await maybeAdvance(A.ctx, A.providers, p);
    write('compositions/scene-0.html', 'first');
    const [first] = await record();
    await enqueueStage(A.ctx, (await getProduction(A.ctx, p.id))!, 'visuals');
    write('compositions/scene-0.html', 'second');
    write('assets/scene-0/card.mp4', 'card');
    write('brief/blueprint.json', '{}'); // another stage's file
    await record();

    expect((await call('POST', `/api/productions/${p.id}/stages/visuals/versions/1/restore`)).status).toBe(200);
    expect(fs.readFileSync(path.join(film, 'compositions/scene-0.html'), 'utf8')).toBe('first');
    expect(fs.existsSync(path.join(film, 'assets/scene-0/card.mp4'))).toBe(false);
    expect(fs.existsSync(path.join(film, 'brief/blueprint.json'))).toBe(true);

    expect((await call('POST', `/api/productions/${p.id}/stages/visuals/versions/2/restore`)).status).toBe(200);
    fs.rmSync(path.join(film, '.store', first!.sha256));
    const refused = await call('POST', `/api/productions/${p.id}/stages/visuals/versions/1/restore`);
    expect([refused.status, refused.body.error]).toEqual([409, expect.stringMatching(/scene-0\.html is gone/)]);
    expect(fs.readFileSync(path.join(film, 'compositions/scene-0.html'), 'utf8')).toBe('second');
  });

  it('sends a version nobody approved back for approval', async () => {
    const r = await call('POST', '/api/projects', { name: 'Revisions 2', settings: {} });
    const p = await createProductionRecord(A.ctx, { projectId: r.body.id, title: 'T', scenario: 'idea_only', config: {}, inputs: {}, userId: null, stages: PLAN });
    await maybeAdvance(A.ctx, A.providers, p);
    await finish(p, 'concept', { idea: 'a' });
    await decideStage(A.ctx, A.providers, p.id, 'concept', 'changes', 'warmer', null); // re-runs it with the note
    await finish(p, 'concept', { idea: 'b' });
    expect((await call('POST', `/api/productions/${p.id}/stages/concept/versions/1/restore`)).status).toBe(200);
    const concept = await stage(p, 'concept');
    expect([concept.status, concept.outputs]).toEqual(['AWAITING_APPROVAL', { idea: 'a' }]);
    // Nothing after it can be restored until it is approved again.
    expect((await call('POST', `/api/productions/${p.id}/stages/script/versions/1/restore`)).body.error).toMatch(/Upstream/);
  });
});
