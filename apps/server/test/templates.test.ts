import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { testApp, session } from './helpers';
import type { App } from '../src/app';

// Production templates (spec 2026-12-10 §3c, M3b): save a production's setup (case, brief fields, style, approval
// preset, client) as a named template of its workspace, start a new production from one, and editing a template
// never changes a production already made from it. No Claude, no rendering.

let A: App;
let cleanup: () => Promise<void>;
type Call = Awaited<ReturnType<typeof session>>['call'];
let owner: { call: Call; id: string };
let other: { call: Call; id: string };
let viewer: { call: Call; id: string };

beforeAll(async () => {
  const t = await testApp();
  A = t.A; cleanup = t.cleanup;
  owner = await session(A, 'owner@example.com');
  other = await session(A, 'other@example.com');
  viewer = await session(A, 'viewer@example.com');
  const [ws] = await A.ctx.db.query<{ workspace_id: string }>(`SELECT workspace_id FROM workspace_members WHERE user_id=$1 AND role='owner'`, [owner.id]);
  await A.ctx.db.query(`INSERT INTO workspace_members(workspace_id, user_id, role) VALUES ($1,$2,'viewer')`, [ws!.workspace_id, viewer.id]);
}, 300_000); // PGlite start-up is slow when the machine is short of memory
afterAll(async () => { await cleanup(); });

const ok = <T = Record<string, any>>(r: { status: number; body: any }) => { expect(r.status, JSON.stringify(r.body)).toBe(200); return r.body as T; };
const client = async (who = owner, name = 'Ridge Coffee') => ok<{ id: string }>(await who.call('POST', '/api/clients', { name }));
const SETUP = { scenario: 'idea_only', approvalPreset: 'autonomous', settings: { style: 'cinematic', aspect: '9:16', objective: 'Order the new roast', audience: 'Coffee buyers 25-40' } };
const production = async (who = owner, over: Record<string, unknown> = {}) =>
  ok<{ id: string; project_id: string }>(await who.call('POST', '/api/productions', { name: 'Tides', idea: 'a film about tides', ...SETUP, ...over }));
const save = (pid: string, name = 'Weekly reel', who = owner) => who.call('POST', `/api/productions/${pid}/template`, { name });

describe('saving a production as a template', () => {
  it("keeps the picked case, the preset, the client and the brief fields and style, and lists it", async () => {
    const c = await client();
    const p = await production(owner, { clientId: c.id });
    const t = ok(await save(p.id));
    expect(t).toMatchObject({
      name: 'Weekly reel', scenario: 'idea_only', approval_preset: 'autonomous', client_id: c.id, client: { id: c.id, name: 'Ridge Coffee' },
      settings: { brief: 'a film about tides', style: 'cinematic', aspect: '9:16', objective: 'Order the new roast', audience: 'Coffee buyers 25-40' },
      role: 'owner',
    });
    expect(ok(await owner.call('GET', `/api/templates/${t.id}`)).name).toBe('Weekly reel');
    expect(ok<{ id: string }[]>(await owner.call('GET', '/api/templates')).map((x) => x.id)).toContain(t.id);
  });

  it('an auto-detected case is saved as auto-detect, not as the case it happened to detect', async () => {
    const p = await production(owner, { scenario: undefined });
    expect(ok(await save(p.id)).scenario).toBeNull();
  });

  it.each([
    ['an empty name', '   '],
    ['an over-long name', 'x'.repeat(81)],
  ])('refuses %s', async (_n, name) => {
    const p = await production();
    const r = await save(p.id, name);
    expect(r.status).toBe(400);
    expect(r.body.code).toBe('validation');
  });

  it('is audited', async () => {
    const p = await production();
    const t = ok(await save(p.id, 'Audited'));
    ok(await owner.call('PATCH', `/api/templates/${t.id}`, { name: 'Audited 2' }));
    ok(await owner.call('DELETE', `/api/templates/${t.id}`));
    const rows = await A.ctx.db.query<{ action: string }>(`SELECT action FROM audit_log WHERE detail->>'templateId'=$1 ORDER BY id`, [t.id]);
    expect(rows.map((r) => r.action)).toEqual(['template.create', 'template.update', 'template.delete']);
  });
});

describe('starting from a template, then editing it', () => {
  it('editing a template never changes a production already made from it', async () => {
    const p = await production();
    const t = ok(await save(p.id, 'Source'));
    // The website starts a production with the template's values, the way it fills the new-production form.
    const made = await production(owner, { name: 'From template', idea: t.settings.brief, scenario: t.scenario, approvalPreset: t.approval_preset, settings: t.settings });
    const before = await A.ctx.db.query<{ settings: Record<string, unknown> }>('SELECT settings FROM projects WHERE id=$1', [made.project_id]);

    const u = ok(await owner.call('PATCH', `/api/templates/${t.id}`, { name: 'Renamed', approvalPreset: 'approval', scenario: null, settings: { style: 'energetic', brief: 'a film about rivers' } }));
    expect(u).toMatchObject({ name: 'Renamed', approval_preset: 'approval', scenario: null, settings: { style: 'energetic', brief: 'a film about rivers', aspect: '9:16' } }); // untouched settings stay

    const after = await A.ctx.db.query<{ settings: Record<string, unknown> }>('SELECT settings FROM projects WHERE id=$1', [made.project_id]);
    expect(after[0]!.settings).toEqual(before[0]!.settings);
    const view = ok(await owner.call('GET', `/api/productions/${made.id}`));
    expect(view.production).toMatchObject({ approval_preset: 'autonomous', scenario: 'idea_only' });
  });

  it('a name-only edit keeps the setup', async () => {
    const t = ok(await save((await production()).id, 'Keep'));
    expect(ok(await owner.call('PATCH', `/api/templates/${t.id}`, { name: 'Kept' }))).toMatchObject({ name: 'Kept', scenario: 'idea_only', approval_preset: 'autonomous', settings: t.settings });
  });

  it('refuses bad settings, an archived client and a client of another workspace', async () => {
    const t = ok(await save((await production()).id));
    const bad = await owner.call('PATCH', `/api/templates/${t.id}`, { settings: { aspect: '2:1' } });
    expect(bad.status).toBe(400);
    const archived = await client(owner, 'Old client');
    ok(await owner.call('POST', `/api/clients/${archived.id}/archive`));
    expect((await owner.call('PATCH', `/api/templates/${t.id}`, { clientId: archived.id })).status).toBe(409);
    const theirs = await client(other, 'Their client');
    expect((await owner.call('PATCH', `/api/templates/${t.id}`, { clientId: theirs.id })).status).toBe(404);
    const mine = await client(owner, 'New client');
    expect(ok(await owner.call('PATCH', `/api/templates/${t.id}`, { clientId: mine.id })).client).toEqual({ id: mine.id, name: 'New client' });
    expect(ok(await owner.call('PATCH', `/api/templates/${t.id}`, { clientId: null })).client).toBeNull();
  });

  it("deleting the template's client leaves the template with no client", async () => {
    const c = await client(owner, 'Short-lived');
    const t = ok(await save((await production(owner, { clientId: c.id })).id));
    ok(await owner.call('DELETE', `/api/clients/${c.id}`));
    expect(ok(await owner.call('GET', `/api/templates/${t.id}`))).toMatchObject({ client_id: null, client: null });
  });

  it('delete removes it', async () => {
    const t = ok(await save((await production()).id, 'Gone'));
    ok(await owner.call('DELETE', `/api/templates/${t.id}`));
    expect((await owner.call('GET', `/api/templates/${t.id}`)).status).toBe(404);
  });
});

describe('who may do what', () => {
  it('a viewer reads but cannot save, edit or delete', async () => {
    const p = await production();
    const t = ok(await save(p.id));
    expect(ok(await viewer.call('GET', `/api/templates/${t.id}`)).role).toBe('viewer');
    expect((await save(p.id, 'Viewer try', viewer)).status).toBe(403);
    expect((await viewer.call('PATCH', `/api/templates/${t.id}`, { name: 'x' })).status).toBe(403);
    expect((await viewer.call('DELETE', `/api/templates/${t.id}`)).status).toBe(403);
  });

  it("another workspace sees nothing: 404 on get, edit, delete and saving from the production, and it is not listed", async () => {
    const p = await production();
    const t = ok(await save(p.id));
    expect((await other.call('GET', `/api/templates/${t.id}`)).status).toBe(404);
    expect((await other.call('PATCH', `/api/templates/${t.id}`, { name: 'x' })).status).toBe(404);
    expect((await other.call('DELETE', `/api/templates/${t.id}`)).status).toBe(404);
    expect((await save(p.id, 'Steal', other)).status).toBe(404);
    expect(ok<{ id: string }[]>(await other.call('GET', '/api/templates')).map((x) => x.id)).not.toContain(t.id);
  });
});
