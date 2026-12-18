import fs from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupCodeFile } from '../src/auth';
import { H, testApp } from './helpers';

// Who may create an account: the first (administrator) needs the one-time setup code, later ones an invite.

let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => { t = await testApp({ registration: 'invite', firstAdminCode: true }); });
afterAll(async () => { await t?.cleanup(); });

const register = (email: string, extra: object = {}) =>
  t.A.app.inject({ method: 'POST', url: '/api/auth/register', headers: H, payload: { email, password: 'correct horse battery', ...extra } });

describe('account lockdown', () => {
  it('needs the setup code for the first account, and an invite for every later one', async () => {
    const file = setupCodeFile(t.dataDir);
    expect(fs.existsSync(file)).toBe(true); // written at start, while there are no accounts
    const code = fs.readFileSync(file, 'utf8').trim();

    expect((await register('admin@example.com')).statusCode).toBe(403);
    expect((await register('admin@example.com', { setupCode: 'x'.repeat(code.length) })).statusCode).toBe(403);
    const first = await register('admin@example.com', { setupCode: code });
    expect(first.statusCode, first.body).toBe(200);
    expect(fs.existsSync(file)).toBe(false); // used once
    expect((await register('again@example.com', { setupCode: code })).json().code).toBe('invite_only');

    // An invited address may sign up; an uninvited one may not.
    const cookie = `sid=${/sid=([^;]+)/.exec(String(first.headers['set-cookie']))![1]}`;
    const call = (method: 'GET' | 'POST', url: string, payload?: object) => t.A.app.inject({ method, url, headers: { ...H, cookie }, payload });
    const [ws] = (await call('GET', '/api/workspaces')).json() as { id: string }[];
    expect((await call('POST', `/api/workspaces/${ws!.id}/invites`, { email: 'ed@example.com', role: 'editor' })).statusCode).toBe(200);
    expect((await register('stranger@example.com')).statusCode).toBe(403);
    expect((await register('ed@example.com')).statusCode).toBe(200);
  });

  it('locks an account after repeated failed sign-ins, whatever address they come from', async () => {
    const login = (password: string, ip: string) => t.A.app.inject({
      method: 'POST', url: '/api/auth/login', headers: { ...H, 'x-forwarded-for': ip }, payload: { email: 'ed@example.com', password }, remoteAddress: ip,
    });
    for (let i = 0; i < 10; i++) expect((await login('wrong password!!', `10.0.0.${i + 1}`)).statusCode).toBe(401);
    const locked = await login('correct horse battery', '10.0.1.1');
    expect(locked.statusCode).toBe(429);
    expect(locked.json().code).toBe('locked');
  });

  it('tells the public health check only what the launcher needs', async () => {
    const h = (await t.A.app.inject({ method: 'GET', url: '/api/health' })).json();
    expect(h.providers).toEqual({ claude: { available: expect.any(Boolean) } });
    expect((await t.A.app.inject({ method: 'GET', url: '/api/providers' })).statusCode).toBe(401);
  });
});
