import crypto from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { Timeline } from '@cutroom/shared';
import { session, testApp } from './helpers';

// Cutting footage by the words in its transcript: the cut joins the ones under review, survives new suggestions, and is applied with them.

let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => { t = await testApp(); });
afterAll(async () => { await t?.cleanup(); });

it('cuts the picked words out of the footage, in the clean audio\'s timing when that is synced', async () => {
  const db = t.A.ctx.db;
  const owner = await session(t.A, 'cutter@example.com');
  const p = (await owner.call('POST', '/api/projects', { name: 'Words' })).body as { id: string };
  const asset = async (kind: string) => {
    const id = crypto.randomUUID();
    await db.query(`INSERT INTO assets(id, project_id, kind, role, name, original_name, storage_key, size, sha256, mime, status, metadata) VALUES ($1,$2,$3,'aroll',$4,$4,$5,1,$5,'x/y','ready','{"duration":10,"width":640,"height":360,"fps":30,"hasAudio":true}')`,
      [id, p.id, kind, kind, `k-${id}`]);
    return id;
  };
  const video = await asset('video'), clean = await asset('audio');
  // The clean audio started 1 s before the camera, so its times are 1 s later than the picture's.
  const words = ['We', 'really', 'really', 'love', 'coffee'].map((text, i) => ({ text, start: 2 + i, end: 2.8 + i }));
  await db.query("INSERT INTO transcripts(asset_id, provider, source, language, text, segments) VALUES ($1,'t','manual','en','t',$2)", [clean, JSON.stringify([{ start: 2, end: 7, text: 't', words }])]);
  await db.query("INSERT INTO analysis_results(asset_id, kind, method, data, provider, source) VALUES ($1,'silence','t','{\"silences\":[],\"auto\":true,\"noiseDb\":null}','t','real')", [clean]);
  await db.query("INSERT INTO sync_records(project_id, video_asset_id, audio_asset_id, offset_ms, method, approved) VALUES ($1,$2,$3,1000,'manual',true)", [p.id, video, clean]);
  const url = `/api/projects/${p.id}/roughcut`;

  const said = (await owner.call('GET', `${url}/words?videoAssetId=${video}`)).body.words as { text: string; start: number; end: number }[];
  expect(said.map((w) => [w.text, w.start])).toEqual([['We', 1], ['really', 2], ['really', 3], ['love', 4], ['coffee', 5]]);

  const cut = await owner.call('POST', `${url}/cut`, { videoAssetId: video, start: said[1]!.start, end: said[2]!.end });
  expect(cut.body).toMatchObject({ status: 'accepted', reason: 'You cut "really really" at 0:02.0' });
  expect(cut.body.payload.start).toBeCloseTo(1.9);
  expect(cut.body.payload.end).toBeCloseTo(3.9);
  expect((await owner.call('POST', `${url}/cut`, { videoAssetId: video, start: 8, end: 9 })).status).toBe(400); // nothing is said there

  expect((await owner.call('POST', `${url}/propose`, { videoAssetId: video, removeFillers: false })).status).toBe(200);
  const list = (await owner.call('GET', `/api/projects/${p.id}/suggestions?kind=cut`)).body as { payload: { kind: string } }[];
  expect(list.filter((s) => s.payload.kind === 'words')).toHaveLength(1);

  expect((await owner.call('POST', `${url}/apply`, { videoAssetId: video })).status).toBe(200);
  const tl = (await owner.call('GET', `/api/projects/${p.id}/timeline`)).body.data as Timeline;
  // The clean audio ends at 9 s of the picture, and so does the sequence.
  expect(tl.tracks.find((x) => x.kind === 'video')!.clips.map((c) => [c.sourceIn, c.duration])).toEqual([[0, 57], [117, 153]]);

  const stranger = await session(t.A, 'stranger@example.com');
  expect((await stranger.call('GET', `${url}/words?videoAssetId=${video}`)).status).toBe(404);
  expect((await stranger.call('POST', `${url}/cut`, { videoAssetId: video, start: 1, end: 2 })).status).toBe(404);
});
