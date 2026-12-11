import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProjectSettingsSchema } from '@cutroom/shared';
import { H, testApp, session } from './helpers';
import type { App } from '../src/app';
import type { ClaudeController } from '../src/claude/controller';
import { Worker } from '../src/jobs';
import { buildHandlers } from '../src/processing';
import { buildProductionHandler } from '../src/ai/production/handler';
import {
  createProductionRecord, decideStage, enqueueStage, getStages, maybeAdvance, reviewStage, type StageDef, type StageRegistry,
} from '../src/ai/production/engine';
import { brandDirection, brandFor } from '../src/ai/production/brand';
import { brandedLook, composeProductionTimeline, LOOKS } from '../src/ai/production/compose';
import { buildDesign } from '../src/ai/design';
import { briefBlock } from '../src/ai/creative';
import { loadTimeline } from '../src/routes/projects';

// Clients and brand profiles (spec 2026-12-10 §3c, M3a): CRUD, workspace isolation, logo, the production link,
// the brand reaching Claude's prompts, the film design and the type, and the feedback memory. No Claude, no rendering.

let A: App;
let cleanup: () => Promise<void>;
type Call = Awaited<ReturnType<typeof session>>['call'];
let owner: { call: Call; cookie: string; id: string };
let other: { call: Call; cookie: string; id: string };
let editor: { call: Call; cookie: string; id: string };
let viewer: { call: Call; cookie: string; id: string };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edit2 clients '));

beforeAll(async () => {
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  owner = await session(A, 'owner@example.com');
  other = await session(A, 'other@example.com');
  editor = await session(A, 'editor@example.com');
  viewer = await session(A, 'viewer@example.com');
  const [ws] = await A.ctx.db.query<{ workspace_id: string }>(`SELECT workspace_id FROM workspace_members WHERE user_id=$1 AND role='owner'`, [owner.id]);
  await A.ctx.db.query(`INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,'editor'), ($1,$3,'viewer')`, [ws!.workspace_id, editor.id, viewer.id]);
}, 120_000);
afterAll(async () => { await cleanup(); fs.rmSync(tmp, { recursive: true, force: true }); });

const BRAND = { name: 'Ridge Coffee', tone: 'warm, unhurried', colors: ['#3b2416', '#d9b26f'], fonts: ['Playfair Display'], references: 'Kinfolk films', notes: 'never show the competitor' };
const newClient = async (over: Record<string, unknown> = {}, who = owner) => {
  const r = await who.call('POST', '/api/clients', { ...BRAND, ...over });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return r.body as { id: string; workspace_id: string; name: string };
};

describe('client CRUD and validation', () => {
  it('creates, reads, updates and lists a client; the logo path never leaves the server', async () => {
    const c = await newClient();
    expect(c).toMatchObject({ name: 'Ridge Coffee', colors: BRAND.colors, fonts: ['Playfair Display'], liked: [], disliked: [], has_logo: false, role: 'owner' });
    expect(c).not.toHaveProperty('logo_path');
    const u = await owner.call('PATCH', `/api/clients/${c.id}`, { tone: 'bold', fonts: ['inter'], liked: ['slow dissolves'] });
    expect(u.status).toBe(200);
    expect(u.body).toMatchObject({ tone: 'bold', fonts: ['Inter'], liked: ['slow dissolves'], name: 'Ridge Coffee' }); // untouched fields stay; fonts get their canonical spelling
    expect((await owner.call('GET', `/api/clients/${c.id}`)).body.tone).toBe('bold');
    expect((await owner.call('GET', '/api/clients')).body.map((x: { id: string }) => x.id)).toContain(c.id);
    const fonts = (await owner.call('GET', '/api/clients/fonts')).body.fonts as string[];
    expect(fonts).toContain('Playfair Display');
    expect(fonts.length).toBeGreaterThan(10);
  });

  it.each([
    ['a bad hex colour', { colors: ['red'] }, /colors/],
    ['a short hex colour', { colors: ['#fff'] }, /colors/],
    ['more than six colours', { colors: Array(7).fill('#112233') }, /colors/],
    ['a font EDIT2 does not bundle', { fonts: ['Comic Sans MS'] }, /not a bundled family: Comic Sans MS/],
    ['an over-long name', { name: 'x'.repeat(81) }, /name/],
    ['an empty name', { name: '   ' }, /name/],
    ['an over-long note', { notes: 'x'.repeat(2001) }, /notes/],
  ])('refuses %s with a typed 400', async (_n, over, msg) => {
    const r = await owner.call('POST', '/api/clients', { ...BRAND, ...over });
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('validation');
    expect(r.body.error).toMatch(msg);
    const c = await newClient();
    const p = await owner.call('PATCH', `/api/clients/${c.id}`, over);
    expect(p.status).toBe(400);
  });

  it('needs a name to create', async () => {
    expect((await owner.call('POST', '/api/clients', { tone: 'x' })).status).toBe(400);
  });

  it('archiving hides a client from the list but not from ?archived=1; unarchive brings it back', async () => {
    const c = await newClient({ name: 'Archive me' });
    const ids = async (q = '') => (await owner.call('GET', `/api/clients${q}`)).body.map((x: { id: string }) => x.id);
    expect((await owner.call('POST', `/api/clients/${c.id}/archive`)).body.archived_at).toBeTruthy();
    expect(await ids()).not.toContain(c.id);
    expect(await ids('?archived=1')).toContain(c.id);
    expect((await owner.call('GET', `/api/clients/${c.id}`)).status).toBe(200);
    expect((await owner.call('POST', `/api/clients/${c.id}/unarchive`)).body.archived_at).toBeNull();
    expect(await ids()).toContain(c.id);
  });

  it('every write is audited', async () => {
    const c = await newClient({ name: 'Audited' });
    await owner.call('PATCH', `/api/clients/${c.id}`, { tone: 'x' });
    await owner.call('POST', `/api/clients/${c.id}/archive`);
    const actions = (await A.ctx.db.query<{ action: string }>(`SELECT action FROM audit_log WHERE detail->>'clientId'=$1 ORDER BY id`, [c.id])).map((r) => r.action);
    expect(actions).toEqual(['client.create', 'client.update', 'client.archive']);
  });

  it('only the workspace owner deletes; the production it was on keeps running with no client', async () => {
    const c = await newClient({ name: 'Delete me' });
    const r = await owner.call('POST', '/api/productions', { name: 'Doomed client', idea: 'a film about tides', clientId: c.id });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect((await editor.call('DELETE', `/api/clients/${c.id}`)).status).toBe(403);
    expect((await owner.call('DELETE', `/api/clients/${c.id}`)).status).toBe(200);
    expect((await owner.call('GET', `/api/clients/${c.id}`)).status).toBe(404);
    const v = await owner.call('GET', `/api/productions/${r.body.id}`);
    expect(v.status).toBe(200);
    expect(v.body.client).toBeNull();
    expect(v.body.production.client_id).toBeNull();
  });
});

describe('who may do what', () => {
  it('a viewer reads but cannot write; an editor writes', async () => {
    const c = await newClient({ name: 'Shared' });
    expect((await viewer.call('GET', `/api/clients/${c.id}`)).status).toBe(200);
    expect((await viewer.call('GET', '/api/clients')).body.map((x: { id: string }) => x.id)).toContain(c.id);
    expect((await viewer.call('PATCH', `/api/clients/${c.id}`, { tone: 'x' })).status).toBe(403);
    expect((await viewer.call('POST', `/api/clients/${c.id}/archive`)).status).toBe(403);
    expect((await viewer.call('DELETE', `/api/clients/${c.id}`)).status).toBe(403);
    expect((await editor.call('PATCH', `/api/clients/${c.id}`, { tone: 'edited' })).body.tone).toBe('edited');
  });

  it('another workspace sees nothing: 404 on get, update, archive, delete and logo, and no attaching to a production', async () => {
    const c = await newClient({ name: 'Private' });
    expect((await other.call('GET', '/api/clients')).body.map((x: { id: string }) => x.id)).not.toContain(c.id);
    for (const [m, u, body] of [
      ['GET', `/api/clients/${c.id}`], ['PATCH', `/api/clients/${c.id}`, { tone: 'x' }], ['POST', `/api/clients/${c.id}/archive`],
      ['DELETE', `/api/clients/${c.id}`], ['GET', `/api/clients/${c.id}/logo`],
    ] as const) expect((await other.call(m, u, body)).status, `${m} ${u}`).toBe(404);
    const up = multipartBuffer(PNG_1PX);
    const r = await A.app.inject({ method: 'POST', url: `/api/clients/${c.id}/logo`, headers: { ...up.headers, cookie: other.cookie }, payload: up.payload });
    expect(r.statusCode).toBe(404);
    const made = await other.call('POST', '/api/productions', { name: 'Sneaky', idea: 'a film about tides', clientId: c.id });
    expect(made.status).toBe(404);
    expect(made.body.code).toBe('not_found');
    // ... and it did not leave a project behind.
    expect((await other.call('GET', '/api/projects')).body.some((p: { name: string }) => p.name === 'Sneaky')).toBe(false);
    expect((await owner.call('GET', `/api/clients/${c.id}`)).body.name).toBe('Private'); // untouched
  });
});

const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
function multipartBuffer(content: Buffer, filename = 'logo.png') {
  const boundary = '----clienttest' + Math.random().toString(36).slice(2);
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: image/png\r\n\r\n`),
    content, Buffer.from(`\r\n--${boundary}--\r\n`)]);
  return { payload, headers: { ...H, 'content-type': `multipart/form-data; boundary=${boundary}` } };
}
const upload = (cl: { cookie: string }, id: string, content: Buffer, filename?: string) => {
  const up = multipartBuffer(content, filename);
  return A.app.inject({ method: 'POST', url: `/api/clients/${id}/logo`, headers: { ...up.headers, cookie: cl.cookie }, payload: up.payload });
};

describe('logo', () => {
  it('accepts a PNG, serves it back, and replaces it with a JPEG', async () => {
    const c = await newClient({ name: 'Logo' });
    const r = await upload(owner, c.id, PNG_1PX);
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json().has_logo).toBe(true);
    const got = await A.app.inject({ method: 'GET', url: `/api/clients/${c.id}/logo`, headers: { ...H, cookie: owner.cookie } });
    expect(got.statusCode).toBe(200);
    expect(got.headers['content-type']).toBe('image/png');
    expect(got.rawPayload.equals(PNG_1PX)).toBe(true);
    const jpg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
    expect((await upload(owner, c.id, jpg, 'x.png')).statusCode).toBe(200); // the filename means nothing, the bytes decide
    const again = await A.app.inject({ method: 'GET', url: `/api/clients/${c.id}/logo`, headers: { ...H, cookie: owner.cookie } });
    expect(again.headers['content-type']).toBe('image/jpeg');
    const [row] = await A.ctx.db.query<{ logo_path: string }>('SELECT logo_path FROM clients WHERE id=$1', [c.id]);
    expect(row!.logo_path).toBe(`clients/${c.id}/logo.jpg`);
    expect(fs.existsSync(path.join(A.ctx.storage.root, `clients/${c.id}/logo.png`))).toBe(false); // no stale copy
  });

  it('rejects a file that is not a PNG or JPEG, even when named like one', async () => {
    const c = await newClient({ name: 'Logo bad' });
    const r = await upload(owner, c.id, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), 'logo.png');
    expect(r.statusCode).toBe(415);
    expect((await owner.call('GET', `/api/clients/${c.id}`)).body.has_logo).toBe(false);
  });

  it('rejects a file over 2 MB', async () => {
    const c = await newClient({ name: 'Logo big' });
    const big = Buffer.concat([PNG_1PX, Buffer.alloc(2 * 1024 * 1024)]);
    const r = await upload(owner, c.id, big);
    expect(r.statusCode).toBe(413);
    expect((await owner.call('GET', `/api/clients/${c.id}`)).body.has_logo).toBe(false);
  });

  it('a viewer cannot upload', async () => {
    const c = await newClient({ name: 'Logo viewer' });
    expect((await upload(viewer, c.id, PNG_1PX)).statusCode).toBe(403);
  });
});

// A production's plan without any real stage work: concept -> script -> storyboard, every one a gate.
const KEYS = ['concept', 'script', 'storyboard'];
const PLAN: StageDef[] = KEYS.map((key, i) => ({ key, title: key, kind: 'creative', requiresApproval: true, applies: true, dependsOn: i ? [KEYS[i - 1]!] : [] }));
async function makeProduction(clientId: string | null, who = owner, settings: Record<string, unknown> = { brief: 'why the ocean has two tides' }) {
  const r = await who.call('POST', '/api/projects', { name: 'Brand', settings });
  expect(r.status, JSON.stringify(r.body)).toBe(200);
  return createProductionRecord(A.ctx, { projectId: r.body.id, title: 'T', scenario: 'idea_only', config: {}, inputs: {}, userId: who.id, stages: PLAN, clientId });
}

describe('productions and clients', () => {
  it('create accepts a clientId, shows it in the view, and the list filters by it', async () => {
    const c = await newClient({ name: 'Linked' });
    const made = await owner.call('POST', '/api/productions', { name: 'With client', idea: 'a film about tides', clientId: c.id });
    expect(made.status, JSON.stringify(made.body)).toBe(200);
    expect(made.body.client_id).toBe(c.id);
    const v = await owner.call('GET', `/api/productions/${made.body.id}`);
    expect(v.body.client).toEqual({ id: c.id, name: 'Linked' });
    const plain = await owner.call('POST', '/api/productions', { name: 'No client', idea: 'a film about tides' });
    expect((await owner.call('GET', `/api/productions/${plain.body.id}`)).body.client).toBeNull();
    const filtered = (await owner.call('GET', `/api/productions?clientId=${c.id}`)).body as { id: string }[];
    expect(filtered.map((p) => p.id)).toEqual([made.body.id]);
    expect((await owner.call('GET', '/api/productions?clientId=nope')).status).toBe(400);
  });

  it('refuses an archived client and an unknown one', async () => {
    const c = await newClient({ name: 'Archived one' });
    await owner.call('POST', `/api/clients/${c.id}/archive`);
    const r = await owner.call('POST', '/api/productions', { name: 'x', idea: 'a film about tides', clientId: c.id });
    expect(r.status).toBe(409);
    const missing = await owner.call('POST', '/api/productions', { name: 'x', idea: 'a film about tides', clientId: '00000000-0000-4000-8000-000000000000' });
    expect(missing.status).toBe(404);
  });

  it('the client can change until the concept has run, then 409', async () => {
    const a = await newClient({ name: 'First' });
    const b = await newClient({ name: 'Second' });
    const prod = await makeProduction(a.id as string);
    const set = await owner.call('PATCH', `/api/productions/${prod.id}`, { clientId: b.id });
    expect(set.status, JSON.stringify(set.body)).toBe(200);
    expect(set.body.client).toEqual({ id: b.id, name: 'Second' });
    expect((await owner.call('PATCH', `/api/productions/${prod.id}`, { clientId: null })).body.client).toBeNull();
    expect((await other.call('PATCH', `/api/productions/${prod.id}`, { clientId: b.id })).status).toBe(404); // not their production
    await enqueueStage(A.ctx, prod, 'concept');
    const late = await owner.call('PATCH', `/api/productions/${prod.id}`, { clientId: a.id });
    expect(late.status).toBe(409);
    expect(late.body.code).toBe('conflict');
    expect((await getStages(A.ctx, prod.id)).length).toBe(3);
  });

  it('a failed concept made nothing, so the client can still change; a made concept locks it', async () => {
    const a = await newClient({ name: 'Failed first' });
    const b = await newClient({ name: 'Failed second' });
    const prod = await makeProduction(a.id as string);
    await enqueueStage(A.ctx, prod, 'concept');
    await A.ctx.db.query(`UPDATE production_stages SET status='FAILED' WHERE production_id=$1 AND stage_key='concept'`, [prod.id]);
    const fixed = await owner.call('PATCH', `/api/productions/${prod.id}`, { clientId: b.id });
    expect(fixed.status, JSON.stringify(fixed.body)).toBe(200);
    await A.ctx.db.query(`UPDATE production_stages SET status='AWAITING_APPROVAL' WHERE production_id=$1 AND stage_key='concept'`, [prod.id]);
    expect((await owner.call('PATCH', `/api/productions/${prod.id}`, { clientId: a.id })).status).toBe(409);
  });

  it("a viewer cannot change a production's client, and another workspace's client cannot be attached", async () => {
    const mine = await newClient({ name: 'Mine' });
    const theirs = await newClient({ name: 'Theirs' }, other);
    const prod = await makeProduction(null);
    expect((await viewer.call('PATCH', `/api/productions/${prod.id}`, { clientId: mine.id })).status).toBe(403);
    expect((await owner.call('PATCH', `/api/productions/${prod.id}`, { clientId: theirs.id })).status).toBe(404);
    const [row] = await A.ctx.db.query<{ client_id: string | null }>('SELECT client_id FROM productions WHERE id=$1', [prod.id]);
    expect(row!.client_id).toBeNull();
  });

  it('attaching to an existing project checks the client too', async () => {
    const theirs = await newClient({ name: 'Theirs 2' }, other);
    const mine = await newClient({ name: 'Mine 2' });
    const p = await owner.call('POST', '/api/projects', { name: 'Existing', settings: { brief: 'why the ocean has two tides' } });
    expect((await owner.call('POST', `/api/projects/${p.body.id}/productions`, { clientId: theirs.id })).status).toBe(404);
    const ok = await owner.call('POST', `/api/projects/${p.body.id}/productions`, { clientId: mine.id });
    expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    expect(ok.body.client_id).toBe(mine.id);
  });
});

describe('workspaces, logo removal and list names', () => {
  const wsOf = async (u: { id: string }) => (await A.ctx.db.query<{ workspace_id: string }>(`SELECT workspace_id FROM workspace_members WHERE user_id=$1 AND role='owner'`, [u.id]))[0]!.workspace_id;
  const projectWs = async (productionId: string) =>
    (await A.ctx.db.query<{ workspace_id: string }>('SELECT p.workspace_id FROM productions pr JOIN projects p ON p.id=pr.project_id WHERE pr.id=$1', [productionId]))[0]!.workspace_id;

  it("a client of the user's second workspace starts a production there; a viewer-only workspace and an existing project of another are refused", async () => {
    const multi = await session(A, 'multi@example.com');
    const ownerWs = await wsOf(owner);
    await A.ctx.db.query(`INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,'editor')`, [ownerWs, multi.id]);
    const c = await newClient({ name: 'Second ws' });
    const r = await multi.call('POST', '/api/productions', { name: 'Lands there', idea: 'a film about tides', clientId: c.id });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await projectWs(r.body.id)).toBe(ownerWs);
    // viewer only: refused, and no project left behind
    const v = await viewer.call('POST', '/api/productions', { name: 'Viewer try', idea: 'a film about tides', clientId: c.id });
    expect(v.status).toBe(404);
    expect((await viewer.call('GET', '/api/projects')).body.some((p: { name: string }) => p.name === 'Viewer try')).toBe(false);
    // an existing project of multi's own workspace + a client of another workspace
    const own = await multi.call('POST', '/api/projects', { name: 'Multi own', settings: { brief: 'why the ocean has two tides' } });
    expect(own.body.workspace_id).not.toBe(ownerWs);
    expect((await multi.call('POST', `/api/projects/${own.body.id}/productions`, { clientId: c.id })).status).toBe(404);
  });

  it('POST /api/clients takes a workspaceId the user can edit', async () => {
    const multi = await session(A, 'multi2@example.com');
    const ownerWs = await wsOf(owner);
    await A.ctx.db.query(`INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,'editor')`, [ownerWs, multi.id]);
    expect((await newClient({ workspaceId: ownerWs }, multi)).workspace_id).toBe(ownerWs);
    expect((await newClient({}, multi)).workspace_id).toBe(await wsOf(multi));
    expect((await viewer.call('POST', '/api/clients', { ...BRAND, workspaceId: ownerWs })).status).toBe(403);
    expect((await other.call('POST', '/api/clients', { ...BRAND, workspaceId: ownerWs })).status).toBe(403);
  });

  it('DELETE logo removes the file and clears it; viewers get 403, outsiders 404', async () => {
    const c = await newClient({ name: 'Logo off' });
    expect((await upload(owner, c.id, PNG_1PX)).statusCode).toBe(200);
    const file = path.join(A.ctx.storage.root, `clients/${c.id}/logo.png`);
    expect(fs.existsSync(file)).toBe(true);
    expect((await viewer.call('DELETE', `/api/clients/${c.id}/logo`)).status).toBe(403);
    expect((await other.call('DELETE', `/api/clients/${c.id}/logo`)).status).toBe(404);
    const r = await owner.call('DELETE', `/api/clients/${c.id}/logo`);
    expect(r.status).toBe(200);
    expect(r.body.has_logo).toBe(false);
    expect(fs.existsSync(file)).toBe(false);
    expect((await owner.call('GET', `/api/clients/${c.id}/logo`)).status).toBe(404);
    expect((await owner.call('DELETE', `/api/clients/${c.id}/logo`)).status).toBe(200); // idempotent
    const actions = (await A.ctx.db.query<{ action: string }>(`SELECT action FROM audit_log WHERE detail->>'clientId'=$1 AND action LIKE 'client.logo%'`, [c.id])).map((x) => x.action);
    expect(actions).toContain('client.logo_remove');
  });

  it('the production list carries the client name, or null', async () => {
    const c = await newClient({ name: 'Listed' });
    const a = await owner.call('POST', '/api/productions', { name: 'L1', idea: 'a film about tides', clientId: c.id });
    const b = await owner.call('POST', '/api/productions', { name: 'L2', idea: 'a film about tides' });
    const rows = (await owner.call('GET', '/api/productions')).body as { id: string; client: unknown }[];
    expect(rows.find((x) => x.id === a.body.id)!.client).toEqual({ id: c.id, name: 'Listed' });
    expect(rows.find((x) => x.id === b.body.id)!.client).toBeNull();
  });
});

describe('the brand reaches Claude', () => {
  const ok = { ok: true, text: '{}', isError: false, model: 'fake', costUsd: 0, durationMs: 1, notes: [] as string[] };
  const recorder = (reply: unknown) => {
    const prompts: string[] = [];
    const ctl = { runJson: async (p: string) => { prompts.push(p); return { data: reply, result: ok }; }, run: async () => ok } as unknown as ClaudeController;
    return { ctl, prompts };
  };
  const expectBrand = (prompt: string | undefined) => {
    for (const t of ['Brand / client:', 'Ridge Coffee', 'warm, unhurried', '#3b2416', 'Playfair Display', 'Kinfolk films', 'never show the competitor', 'fast whip pans', 'slow dissolves'])
      expect(prompt, t).toContain(t);
  };
  let client: string;
  beforeAll(async () => {
    client = (await newClient({ name: 'Ridge Coffee', liked: ['slow dissolves'], disliked: ['fast whip pans'] })).id;
    // Earlier tests started productions whose concept jobs are still queued; draining here must run only this test's jobs.
    await A.ctx.db.query(`UPDATE jobs SET status='cancelled', finished_at=now() WHERE status='queued'`);
  });

  it('brandFor builds the context from the production client, and null without one', async () => {
    const withClient = await makeProduction(client);
    const b = await brandFor(A.ctx, withClient);
    expect(b).toMatchObject({ name: 'Ridge Coffee', colors: BRAND.colors, fonts: BRAND.fonts, liked: ['slow dissolves'], disliked: ['fast whip pans'], notes: BRAND.notes });
    expect(await brandFor(A.ctx, await makeProduction(null))).toBeNull();
    expect(briefBlock(ProjectSettingsSchema.parse({}), null)).not.toContain('Brand');
  });

  it('the concept stage (idea blueprint) and a storyboard revision send the brand block', async () => {
    const r = recorder({ concept: 'c', narrative: 'n', toneAndStyle: 't', needsVoiceover: false, musicDirection: '', scenes: [{ index: 0, durationSec: 3, visual: 'v', narration: 'n' }] });
    A.providers.claude = r.ctl;
    try {
      const prod = await makeProduction(client);
      await enqueueStage(A.ctx, prod, 'concept'); await A.worker!.drain(60_000);
      expect(r.prompts.length).toBeGreaterThan(0);
      expectBrand(r.prompts[0]);
      // A change request on the storyboard goes through reviseScenes.
      const [s] = (await getStages(A.ctx, prod.id)).filter((x) => x.stage_key === 'storyboard');
      await A.ctx.db.query(`UPDATE production_stages SET status='NOT_STARTED' WHERE id=$1`, [s!.id]);
      await A.ctx.db.query(`UPDATE production_stages SET status='APPROVED', outputs=$2 WHERE production_id=$1 AND stage_key IN ('concept','script')`,
        [prod.id, JSON.stringify({ concept: 'c', scenes: [{ index: 0, durationSec: 3, visual: 'v', narration: 'n' }] })]);
      await A.ctx.db.query('INSERT INTO production_approvals(stage_id, decision, feedback, stage_version) VALUES ($1,$2,$3,0)', [s!.id, 'changes', 'tighter']);
      r.prompts.length = 0;
      await enqueueStage(A.ctx, (await A.ctx.db.query<any>('SELECT * FROM productions WHERE id=$1', [prod.id]))[0], 'storyboard'); await A.worker!.drain(60_000);
      expect(r.prompts.find((p) => p.includes('You are revising the storyboard'))).toBeDefined();
      expectBrand(r.prompts.find((p) => p.includes('You are revising the storyboard')));
    } finally {
      A.providers.claude = null;
    }
  });

  it('the critics at a gate see the brand', async () => {
    const r = recorder({ verdict: 'pass', issues: [] });
    const reg: StageRegistry = { concept: async () => ({ outputs: { concept: 'c', scenes: [] }, reasoning: '' }) };
    const prod = await makeProduction(client);
    const w = new Worker(A.ctx, buildHandlers(A.providers, { production_stage: buildProductionHandler({ ...A.providers, claude: r.ctl }, reg) }), 1);
    await maybeAdvance(A.ctx, A.providers, prod);
    await w.drain();
    expect(r.prompts.length).toBeGreaterThan(0);
    expectBrand(r.prompts[0]);
  });
});

describe('the brand shapes the design and the type', () => {
  const direction = {
    palette: ['#0B1020', '#1E2A4A', '#E8EEF8', '#FF6B35'], typeface: 'Segoe UI', lighting: '', motionLanguage: '', editingLanguage: '', rationale: '',
    grade: 'auto' as const, preset: 'blue-professional', motionPersonality: 'precise', texture: 'none',
  };

  it('brand colours replace the blueprint palette in buildDesign, and a low-contrast set falls back and says so', async () => {
    expect(brandDirection(direction, null)).toBe(direction);
    expect(brandDirection(direction, { colors: [] })).toBe(direction);
    const branded = brandDirection(direction, { colors: ['#102a43', '#f0f4f8', '#ff9f1c'] })!;
    expect(branded.palette).toEqual(['#102a43', '#f0f4f8', '#ff9f1c']);
    const good = await buildDesign(branded, 'explainer', path.join(tmp, 'design good'));
    expect(good.paletteRejected).toBe(false);
    expect(good.designMd).toContain('#102a43, #f0f4f8, #ff9f1c');
    const grey = await buildDesign(brandDirection(direction, { colors: ['#777777', '#787878'] })!, 'explainer', path.join(tmp, 'design grey'));
    expect(grey.paletteRejected).toBe(true);
    expect(grey.designMd).toMatch(/preset's own palette/);
  });

  it('brand colours and the first font override the look: title colour, accent, font; captions keep their own colour', () => {
    const look = LOOKS.clean;
    expect(brandedLook(look, null)).toBe(look);
    const b = brandedLook(look, { colors: ['#3b2416', '#d9b26f', '#000000'], fonts: ['Playfair Display', 'Inter'] });
    expect(b.title).toMatchObject({ font: 'Playfair Display', color: '#3b2416', accent: '#d9b26f', bold: true });
    expect(b.caption).toMatchObject({ font: 'Playfair Display', color: look.caption.color, accent: '#d9b26f' });
    expect(b.titleAnimation).toBe(look.titleAnimation);
    // One colour: the accent stays the style's own.
    expect(brandedLook(look, { colors: ['#3b2416'] }).title).toMatchObject({ color: '#3b2416', accent: look.title.accent, font: look.title.font });
  });

  it('compose puts the brand on the titles and captions of the timeline', async () => {
    const r = await owner.call('POST', '/api/projects', { name: 'Brand compose', settings: { aspect: '16:9', resolution: '720p', fps: 30, style: 'clean' } });
    const scenes = [0, 1].map((index) => ({ index, durationSec: 4, visual: 'beans', narration: 'Roasted slowly, every morning.', onScreenText: index ? 'Small batch' : 'Roasted today' }));
    const base = { scenario: 'idea_only' as const, scenes, visuals: [], footage: [], voiceover: null, wantCaptions: false, addCaptionsFromNarration: true };
    await composeProductionTimeline(A.ctx, r.body.id, null, { ...base, brand: { colors: ['#3b2416', '#d9b26f'], fonts: ['Playfair Display'] } });
    const tl = (await loadTimeline(A.ctx, r.body.id)).data;
    const titles = tl.tracks.find((t) => t.kind === 'graphics')!.clips;
    expect(titles.length).toBeGreaterThan(0);
    for (const c of titles) expect(c.style).toMatchObject({ font: 'Playfair Display', color: '#3b2416', accent: '#d9b26f' });
    expect(tl.captionStyle).toMatchObject({ font: 'Playfair Display', accent: '#d9b26f' });
  }, 120_000);
});

describe('feedback memory', () => {
  const liked = async (id: string) => (await A.ctx.db.query<{ liked: string[]; disliked: string[] }>('SELECT liked, disliked FROM clients WHERE id=$1', [id]))[0]!;
  const awaiting = (prodId: string, key: string) =>
    A.ctx.db.query(`UPDATE production_stages SET status='AWAITING_APPROVAL', needs_review=false WHERE production_id=$1 AND stage_key=$2`, [prodId, key]);

  it('an approval with remember adds the note to liked; changes add it to disliked; without remember nothing is kept', async () => {
    const c = await newClient({ name: 'Memory' });
    const prod = await makeProduction(c.id as string);
    await awaiting(prod.id, 'concept');
    const a = await owner.call('POST', `/api/productions/${prod.id}/stages/concept/decision`, { decision: 'approved', feedback: 'love the slow open', remember: true });
    expect(a.status, JSON.stringify(a.body)).toBe(200);
    expect(await liked(c.id)).toEqual({ liked: ['love the slow open'], disliked: [] });
    await awaiting(prod.id, 'script');
    await owner.call('POST', `/api/productions/${prod.id}/stages/script/decision`, { decision: 'approved', feedback: 'not kept' });
    await awaiting(prod.id, 'storyboard');
    const ch = await owner.call('POST', `/api/productions/${prod.id}/stages/storyboard/decision`, { decision: 'changes', feedback: 'no whip pans', remember: true });
    expect(ch.status, JSON.stringify(ch.body)).toBe(200);
    expect(await liked(c.id)).toEqual({ liked: ['love the slow open'], disliked: ['no whip pans'] });
    // remember with no note, or on a production with no client, is a quiet no-op
    await awaiting(prod.id, 'concept');
    await decideStage(A.ctx, A.providers, prod.id, 'concept', 'approved', '  ', owner.id, true);
    const bare = await makeProduction(null);
    await awaiting(bare.id, 'concept');
    expect((await decideStage(A.ctx, A.providers, bare.id, 'concept', 'approved', 'a note', owner.id, true)).ok).toBe(true);
    expect(await liked(c.id)).toEqual({ liked: ['love the slow open'], disliked: ['no whip pans'] });
  });

  it('keeps only the newest 20', async () => {
    const c = await newClient({ name: 'Cap' });
    const prod = await makeProduction(c.id as string);
    for (let i = 0; i < 23; i++) {
      await awaiting(prod.id, 'concept');
      await decideStage(A.ctx, A.providers, prod.id, 'concept', 'approved', `note ${i}`, owner.id, true);
    }
    const l = (await liked(c.id)).liked;
    expect(l).toHaveLength(20);
    expect(l[0]).toBe('note 3');
    expect(l[19]).toBe('note 22');
  });

  it('a review verdict with remember adds the note: looks good to liked, request changes to disliked', async () => {
    const c = await newClient({ name: 'Review memory' });
    const prod = await makeProduction(c.id as string);
    await A.ctx.db.query(`UPDATE production_stages SET status='APPROVED', needs_review=true WHERE production_id=$1 AND stage_key='concept'`, [prod.id]);
    expect((await reviewStage(A.ctx, A.providers, prod.id, 'concept', 'ok', 'clean grade', owner.id, true)).ok).toBe(true);
    await A.ctx.db.query(`UPDATE production_stages SET status='APPROVED', needs_review=true WHERE production_id=$1 AND stage_key='concept'`, [prod.id]);
    const r = await owner.call('POST', `/api/productions/${prod.id}/stages/concept/review`, { decision: 'changes', feedback: 'too busy', remember: true });
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(await liked(c.id)).toEqual({ liked: ['clean grade'], disliked: ['too busy'] });
  });
});
