import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeFixtures } from './fixtures';
import { multipart, session, testApp } from './helpers';
import type { App } from '../src/app';
import { enqueue } from '../src/jobs';

// The same file in a second project: its analysis and transcript come from the first, but never from another workspace.

const fx = makeFixtures(path.join(os.tmpdir(), 'cutroom-fixtures'));
let A: App;
let cleanup: () => Promise<void>;
beforeAll(async () => { const t = await testApp(); A = t.A; cleanup = t.cleanup; }, 120_000);
afterAll(() => cleanup());

type Person = Awaited<ReturnType<typeof session>>;
let heard = 0;

async function filmed(who: Person) {
  const projectId = (await who.call('POST', '/api/projects', { name: 'Same file' })).body.id as string;
  const form = multipart([{ path: fx.video }]);
  const up = await A.app.inject({ method: 'POST', url: `/api/projects/${projectId}/assets`, payload: form.payload, headers: { ...form.headers, cookie: who.cookie } });
  const assetId = up.json().results[0].id as string;
  await A.worker!.drain();
  await enqueue(A.ctx, 'transcribe', { projectId, assetId, maxAttempts: 1 });
  await A.worker!.drain();
  const analysis = await A.ctx.db.query<{ kind: string; data: unknown }>(`SELECT kind, data FROM analysis_results WHERE asset_id=$1 AND source='real' ORDER BY kind`, [assetId]);
  const [t] = await A.ctx.db.query<{ text: string }>('SELECT text FROM transcripts WHERE asset_id=$1', [assetId]);
  const reused = await A.ctx.db.query(`SELECT 1 FROM job_events e JOIN jobs j ON j.id=e.job_id WHERE j.asset_id=$1 AND e.message LIKE '%before in this workspace%'`, [assetId]);
  return { projectId, assetId, analysis, text: t?.text, reused: reused.length };
}

describe('a file this workspace has worked on before', () => {
  it('is not analysed or transcribed twice', async () => {
    A.providers.transcription = {
      name: 'stand-in',
      transcribe: async () => ({ provider: 'stand-in', language: 'en', segments: [{ start: 0, end: 1, text: `take ${++heard}` }] }),
    } as never;
    const me = await session(A, 'reuse@example.com');
    const first = await filmed(me);
    expect(first).toMatchObject({ text: 'take 1', reused: 0 });
    expect(first.analysis.map((r) => r.kind)).toEqual(['loudness', 'quality', 'scenes', 'silence']);

    const second = await filmed(me);
    expect(second).toMatchObject({ text: 'take 1', reused: 2, analysis: first.analysis });

    // Asking again for a file that has a transcript listens again.
    await enqueue(A.ctx, 'transcribe', { projectId: second.projectId, assetId: second.assetId, maxAttempts: 1 });
    await A.worker!.drain();
    expect((await A.ctx.db.query('SELECT text FROM transcripts WHERE asset_id=$1', [second.assetId]))[0]).toEqual({ text: 'take 2' });

    expect(await filmed(await session(A, 'reuse-stranger@example.com'))).toMatchObject({ text: 'take 3', reused: 0 });
  }, 300_000);
});
