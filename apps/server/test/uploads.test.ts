import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { makeFixtures } from './fixtures';
import { resumableUpload, session, testApp } from './helpers';

const fx = makeFixtures(path.join(os.tmpdir(), 'cutroom-fixtures'));
let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => { t = await testApp(); });
afterAll(async () => { await t?.cleanup(); });

describe('resumable uploads', () => {
  it('uploads in chunks, rejects wrong offsets, resumes from the server offset, dedupes and isolates users', async () => {
    const { call } = await session(t.A, 'up@example.com');
    const p = (await call('POST', '/api/projects', { name: 'Uploads' })).body;
    const size = fs.statSync(fx.video).size;
    const data = fs.readFileSync(fx.video);
    const oct = { 'content-type': 'application/octet-stream' };

    const s = (await call('POST', `/api/projects/${p.id}/uploads`, { name: 'interview.mp4', size })).body;
    expect(s.received).toBe(0);
    // first chunk
    expect((await call('PUT', `/api/uploads/${s.id}?offset=0`, data.subarray(0, 1_000_000), oct)).body.received).toBe(1_000_000);
    // a client that lost track and resends from 0 is told where to continue
    const wrong = await call('PUT', `/api/uploads/${s.id}?offset=0`, data.subarray(0, 1000), oct);
    expect(wrong.status).toBe(409);
    expect(wrong.body.code).toBe('offset_mismatch');
    // "page reload": ask the server, then continue
    const status = (await call('GET', `/api/uploads/${s.id}`)).body;
    expect(status).toMatchObject({ status: 'open', received: 1_000_000 });
    // completing early is refused
    expect((await call('POST', `/api/uploads/${s.id}/complete`)).status).toBe(409);
    // sending past the declared size is refused and leaves the offset unchanged
    const over = await call('PUT', `/api/uploads/${s.id}?offset=1000000`, Buffer.alloc(size), oct);
    expect(over.status).toBe(413);
    expect((await call('GET', `/api/uploads/${s.id}`)).body.received).toBe(1_000_000);
    // another user cannot see or write it
    const other = await session(t.A, 'other@example.com');
    expect((await other.call('GET', `/api/uploads/${s.id}`)).status).toBe(404);
    expect((await other.call('PUT', `/api/uploads/${s.id}?offset=1000000`, data.subarray(1_000_000), oct)).status).toBe(404);
    // rest of the file
    expect((await call('PUT', `/api/uploads/${s.id}?offset=1000000`, data.subarray(1_000_000), oct)).body.received).toBe(size);
    const done = await call('POST', `/api/uploads/${s.id}/complete`);
    expect(done.status, JSON.stringify(done.body)).toBe(201);
    expect(done.body.result).toMatchObject({ kind: 'video', name: 'interview', size });
    expect((await call('GET', `/api/uploads/${s.id}`)).body.status).toBe('completed');

    // same bytes again -> duplicate, nothing stored
    const again = await resumableUpload(call, p.id, fx.video, 700_000);
    expect(again.complete.status).toBe(400);
    expect(again.complete.body.result.duplicateOf).toBe(done.body.result.id);

    // content is still validated: a text file named .mp4 is rejected after upload
    const fake = await resumableUpload(call, p.id, fx.fake, 1000);
    expect(fake.complete.status).toBe(400);
    expect(fake.complete.body.result.error).toMatch(/Unrecognized|corrupt/);

    // declared size over the limit is refused up front
    expect((await call('POST', `/api/projects/${p.id}/uploads`, { name: 'huge.mov', size: 10 * 1024 ** 4 })).status).toBe(413);

    // aborted upload removes its partial file
    const ab = (await call('POST', `/api/projects/${p.id}/uploads`, { name: 'x.mp4', size: 10 })).body;
    await call('PUT', `/api/uploads/${ab.id}?offset=0`, Buffer.alloc(5), oct);
    expect((await call('DELETE', `/api/uploads/${ab.id}`)).status).toBe(200);
    expect(fs.existsSync(path.join(t.dataDir, 'tmp', `upload-${ab.id}.part`))).toBe(false);
    expect((await call('PUT', `/api/uploads/${ab.id}?offset=5`, Buffer.alloc(5), oct)).status).toBe(409);
  });
});
