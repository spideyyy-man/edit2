import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { decrypt, encrypt, SettingsService } from '../src/settings';
import type { Providers } from '../src/providers';
import { makeFixtures } from './fixtures';
import { multipart, session, testApp } from './helpers';

const fx = makeFixtures(path.join(os.tmpdir(), 'cutroom-fixtures'));
let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => { t = await testApp(); });
afterAll(async () => { await t?.cleanup(); });

describe('instance settings', () => {
  it('encrypts round-trip and detects tampering', () => {
    const key = Buffer.alloc(32, 7);
    const box = encrypt(key, 'sk-secret-value');
    expect(box).not.toContain('sk-secret');
    expect(decrypt(key, box)).toBe('sk-secret-value');
    const [v, iv, tag, data] = box.split('.');
    const flipped = Buffer.from(data!, 'base64');
    flipped[0] = flipped[0]! ^ 1;
    expect(() => decrypt(key, [v, iv, tag, flipped.toString('base64')].join('.'))).toThrow();
  });

  it('looks for installed tools again after two minutes, not on every opening of Settings', async () => {
    await t.A.ctx.db.query('INSERT INTO app_settings(id) VALUES (1) ON CONFLICT DO NOTHING');
    const providers = { ...t.A.providers } as Providers;
    const service = new SettingsService({ ...t.A.ctx, cfg: { ...t.A.ctx.cfg } }, providers);
    await service.refresh(true);
    const found = providers.status;
    await service.refresh(true);
    expect(providers.status).toBe(found);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 121_000);
    try { await service.refresh(true); } finally { clock.mockRestore(); }
    expect(providers.status).not.toBe(found);
  }, 60_000);

  it('first user is admin; admin edits apply live; keys are encrypted and never returned', async () => {
    const admin = await session(t.A, 'admin@example.com');
    const user = await session(t.A, 'member@example.com');
    expect((await admin.call('GET', '/api/auth/me')).body.isAdmin).toBe(true);
    expect((await user.call('GET', '/api/auth/me')).body.isAdmin).toBe(false);
    expect((await user.call('GET', '/api/settings')).status).toBe(403);
    expect((await user.call('PUT', '/api/settings', { settings: { brandName: 'X' } })).status).toBe(403);

    let view = (await admin.call('GET', '/api/settings')).body;
    expect(view.secrets.openaiApiKey).toMatchObject({ set: false, source: 'default' });
    expect(view.providers.transcription.available).toBe(false);

    const key = 'sk-test-0123456789abcdefWXYZ';
    const put = await admin.call('PUT', '/api/settings', { settings: { brandName: 'Studio One', maxUploadMb: 1 }, secrets: { openaiApiKey: key } });
    expect(put.status, JSON.stringify(put.body)).toBe(200);
    view = put.body;
    expect(JSON.stringify(view)).not.toContain(key);
    expect(view.secrets.openaiApiKey).toEqual({ set: true, hint: '…WXYZ', source: 'app' });
    expect(view.settings.brandName).toEqual({ value: 'Studio One', source: 'app' });
    // provider becomes available without a restart (not called: no network in tests)
    expect(view.providers.transcription).toMatchObject({ available: true, name: 'openai:whisper-1' });
    expect((await user.call('GET', '/api/providers')).body.transcription.available).toBe(true);
    // stored encrypted
    const [row] = await t.A.ctx.db.query<{ secrets: Record<string, string> }>('SELECT secrets FROM app_settings');
    expect(JSON.stringify(row!.secrets)).not.toContain(key);
    expect(row!.secrets.openaiApiKey).toMatch(/^v1\./);
    // brand and upload limit take effect immediately
    expect((await user.call('GET', '/api/auth/me')).body.brand).toBe('Studio One');
    const p = (await user.call('POST', '/api/projects', { name: 'Limits' })).body;
    const up = multipart([{ path: fx.video }]); // 2.4 MB > 1 MB limit
    const r = await t.A.app.inject({ method: 'POST', url: `/api/projects/${p.id}/assets`, payload: up.payload, headers: { ...up.headers, cookie: user.cookie } });
    expect(r.statusCode).toBe(400);
    expect(r.json().results[0].error).toMatch(/exceeds 1 MB/);

    // validation
    expect((await admin.call('PUT', '/api/settings', { settings: { whisperPython: 'C:/Windows/System32/cmd.exe' } })).status).toBe(400);
    expect((await admin.call('PUT', '/api/settings', { settings: { anthropicModel: 'bad model id!' } })).status).toBe(400);
    expect((await admin.call('PUT', '/api/settings', { settings: { unknownThing: 1 } })).status).toBe(400);

    // reset to environment/default
    view = (await admin.call('PUT', '/api/settings', { settings: { brandName: null, maxUploadMb: null }, secrets: { openaiApiKey: null } })).body;
    expect(view.secrets.openaiApiKey.set).toBe(false);
    expect(view.providers.transcription.available).toBe(false);
    expect(view.settings.brandName.source).not.toBe('app');

    const sys = (await admin.call('GET', '/api/system')).body;
    expect(sys.ffmpeg).toMatch(/ffmpeg version/);
    expect(sys.database).toMatch(/PGlite/);
    expect((await user.call('GET', '/api/system')).status).toBe(403);
  });

  it('changes password and signs out other sessions', async () => {
    const a = await session(t.A, 'pw@example.com');
    const second = await t.A.app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-requested-with': 'cutroom' }, payload: { email: 'pw@example.com', password: 'correct horse battery' } });
    const otherCookie = `sid=${/sid=([^;]+)/.exec(String(second.headers['set-cookie']))![1]}`;
    expect((await a.call('POST', '/api/auth/password', { current: 'wrong password', next: 'a-brand-new-password' })).status).toBe(400);
    expect((await a.call('POST', '/api/auth/password', { current: 'correct horse battery', next: 'short' })).status).toBe(400);
    expect((await a.call('POST', '/api/auth/password', { current: 'correct horse battery', next: 'a-brand-new-password' })).status).toBe(200);
    expect((await a.call('GET', '/api/auth/me')).status).toBe(200); // this session stays
    expect((await t.A.app.inject({ method: 'GET', url: '/api/auth/me', headers: { cookie: otherCookie } })).statusCode).toBe(401);
    const login = (pw: string) => t.A.app.inject({ method: 'POST', url: '/api/auth/login', headers: { 'x-requested-with': 'cutroom' }, payload: { email: 'pw@example.com', password: pw } });
    expect((await login('correct horse battery')).statusCode).toBe(401);
    expect((await login('a-brand-new-password')).statusCode).toBe(200);
    expect((await a.call('POST', '/api/auth/logout-others')).body.signedOut).toBe(1);
  });
});
