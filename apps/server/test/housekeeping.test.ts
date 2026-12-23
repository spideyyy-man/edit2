import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { H, session, testApp } from './helpers';
import type { App } from '../src/app';
import { maintenance } from '../src/app';
import { resetCodeFile, takeResetCode } from '../src/auth';
import { backupDatabase } from '../src/backup';
import { openDb } from '../src/db';
import { enqueue } from '../src/jobs';
import { createProductionRecord } from '../src/ai/production/engine';

// Keeping a studio in order over months: disk space, backups, a forgotten password, and what a deleted project leaves behind.

let A: App, dataDir: string, cleanup: () => Promise<void>;
let owner: Awaited<ReturnType<typeof session>>;
beforeAll(async () => { ({ A, dataDir, cleanup } = await testApp()); owner = await session(A, 'keeper@example.com'); }, 120_000);
afterAll(() => cleanup());

const newProject = async () => (await owner.call('POST', '/api/projects', { name: 'Keep' })).body.id as string;
const newProduction = (projectId: string) => createProductionRecord(A.ctx, {
  projectId, title: 'Film', scenario: 'video_only', config: {}, inputs: {}, userId: null,
  stages: [{ key: 'script', title: 'The script', kind: 'creative', requiresApproval: true, applies: true, dependsOn: [] }],
});
async function newExport(projectId: string, status = 'succeeded') {
  const id = crypto.randomUUID(), key = `projects/${projectId}/exports/${id}.mp4`;
  const file = A.ctx.storage.pathFor(key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'film');
  await A.ctx.db.query(`INSERT INTO exports(id, project_id, settings, timeline_revision, status, storage_key) VALUES ($1,$2,'{}',1,$3,$4)`, [id, projectId, status, key]);
  return { id, file, url: `/api/exports/${id}` };
}

describe('deleting an export', () => {
  it('removes the file and the row, for an editor of the project only', async () => {
    const e = await newExport(await newProject());
    expect((await (await session(A, 'stranger@example.com')).call('DELETE', e.url)).status).toBe(404);
    expect(fs.existsSync(e.file)).toBe(true);
    expect((await owner.call('DELETE', e.url)).status).toBe(204);
    expect(fs.existsSync(e.file)).toBe(false);
    expect((await owner.call('DELETE', e.url)).status).toBe(404);
  });

  it('refuses one being made, on a live review link, or delivered', async () => {
    const pid = await newProject(), prod = await newProduction(pid);
    expect((await owner.call('DELETE', (await newExport(pid, 'rendering')).url)).status).toBe(409);
    const e = await newExport(pid);
    const link = (await owner.call('POST', `/api/productions/${prod.id}/review-links`)).body;
    expect((await owner.call('DELETE', e.url)).body.error).toMatch(/review link/);
    await owner.call('DELETE', `/api/productions/${prod.id}/review-links/${link.id}`);
    await owner.call('POST', `/api/productions/${prod.id}/delivered`, { to: 'Acme' });
    expect((await owner.call('DELETE', e.url)).body.error).toMatch(/delivered/);
    expect(fs.existsSync(e.file)).toBe(true);
  });
});

describe('a deleted project', () => {
  it('closes its review links, and after 30 days takes its films\' folders with it', async () => {
    const pid = await newProject(), prod = await newProduction(pid), kept = await newProduction(await newProject());
    await newExport(pid);
    const link = (await owner.call('POST', `/api/productions/${prod.id}/review-links`)).body as { path: string };
    const seen = async () => (await A.app.inject({ method: 'GET', url: `/api/review/${link.path.split('/').pop()}`, headers: H })).statusCode;
    const folder = (id: string) => path.join(A.ctx.storage.root, 'productions', id);
    for (const id of [prod.id, kept.id]) { fs.mkdirSync(path.join(folder(id), 'film'), { recursive: true }); fs.writeFileSync(path.join(folder(id), 'film', 'index.html'), 'x'); }
    expect(await seen()).toBe(200);
    await owner.call('DELETE', `/api/projects/${pid}`);
    expect(await seen()).toBe(404);

    await maintenance(A.ctx);
    expect(fs.existsSync(folder(prod.id))).toBe(true); // it can still be restored
    await A.ctx.db.query(`UPDATE projects SET deleted_at=now() - interval '31 days' WHERE id=$1`, [pid]);
    await maintenance(A.ctx);
    expect(fs.existsSync(folder(prod.id))).toBe(false);
    expect(fs.existsSync(folder(kept.id))).toBe(true);
  });
});

describe('trying a job again', () => {
  it('says so when the same work already waits, and sends a film stage to its page', async () => {
    const projectId = await newProject();
    const runAfter = new Date(Date.now() + 3_600_000);
    const old = await enqueue(A.ctx, 'sync', { projectId, dedupeKey: 'same', runAfter });
    await A.ctx.db.query(`UPDATE jobs SET status='failed' WHERE id=$1`, [old.id]);
    await enqueue(A.ctx, 'sync', { projectId, dedupeKey: 'same', runAfter });
    expect(await owner.call('POST', `/api/jobs/${old.id}/retry`)).toMatchObject({ status: 409, body: { error: 'The same work is already waiting or running.' } });
    const stage = await enqueue(A.ctx, 'production_stage', { projectId, runAfter });
    await A.ctx.db.query(`UPDATE jobs SET status='failed' WHERE id=$1`, [stage.id]);
    expect((await owner.call('POST', `/api/jobs/${stage.id}/retry`)).status).toBe(409);
  });
});

describe('placing B-roll', () => {
  it('places only the newest proposals', async () => {
    const pid = await newProject(), asset = crypto.randomUUID();
    await A.ctx.db.query(`INSERT INTO assets(id, project_id, kind, role, name, original_name, storage_key, size, sha256, mime, status) VALUES ($1,$2,'image','broll','tree','tree.png','x',1,'x','image/png','ready')`, [asset, pid]);
    const add = async (batch: string, start: number, at: string) => (await A.ctx.db.query<{ id: string }>(
      `INSERT INTO suggestions(project_id, kind, batch, status, payload, reason, method, created_at) VALUES ($1,'broll',$2,'accepted',$3,'r','m',now() - $4::interval) RETURNING id`,
      [pid, batch, JSON.stringify({ start, end: start + 3, assetId: asset }), at]))[0]!.id;
    const old = await add('old', 0, '1 hour'), now = await add('new', 10, '0 seconds');
    expect(await owner.call('POST', `/api/projects/${pid}/broll/apply`)).toMatchObject({ status: 200, body: { placed: 1, skipped: 0 } });
    const rows = await A.ctx.db.query<{ id: string; status: string }>('SELECT id, status FROM suggestions WHERE project_id=$1', [pid]);
    expect(Object.fromEntries(rows.map((r) => [r.id, r.status]))).toEqual({ [old]: 'accepted', [now]: 'applied' });
  });
});

describe('the production page', () => {
  it('is not sent again unchanged, and never to somebody else; the list names the step that waits', async () => {
    const prod = await newProduction(await newProject()), url = `/api/productions/${prod.id}`;
    const first = await owner.call('GET', url);
    const etag = String(first.raw.headers.etag);
    expect(first.raw.headers['cache-control']).toBe('private, no-cache');
    expect((await owner.call('GET', url, undefined, { 'if-none-match': etag })).status).toBe(304);
    expect((await (await session(A, 'passer-by@example.com')).call('GET', url, undefined, { 'if-none-match': etag })).status).toBe(404);
    const waiting = async () => (await owner.call('GET', '/api/productions')).body.find((p: { id: string }) => p.id === prod.id).waiting_stage;
    expect(await waiting()).toBeNull();
    await A.ctx.db.query(`UPDATE production_stages SET status='AWAITING_APPROVAL' WHERE production_id=$1`, [prod.id]);
    expect(await waiting()).toBe('The script');
    expect((await owner.call('GET', url, undefined, { 'if-none-match': etag })).status).toBe(200);
  });
});

describe('the daily database backup', () => {
  it('waits for free memory and for running work, keeps seven, and restores with tar', async () => {
    const dir = path.join(dataDir, 'backups'), plenty = () => 2 ** 40;
    fs.mkdirSync(dir, { recursive: true });
    for (let d = 1; d <= 9; d++) fs.writeFileSync(path.join(dir, `edit2-2020-01-0${d}.tar.gz`), 'old');
    fs.writeFileSync(path.join(dir, 'my-own-copy.tar.gz'), 'mine');
    expect(await backupDatabase(A.ctx, () => 300 * 1024 ** 2)).toBeNull();
    const job = await enqueue(A.ctx, 'sync', { projectId: await newProject(), runAfter: new Date(Date.now() + 3_600_000) });
    await A.ctx.db.query(`UPDATE jobs SET status='running' WHERE id=$1`, [job.id]);
    expect(await backupDatabase(A.ctx, plenty)).toBeNull();
    await A.ctx.db.query(`UPDATE jobs SET status='cancelled' WHERE id=$1`, [job.id]);

    const file = (await backupDatabase(A.ctx, plenty))!;
    expect(await backupDatabase(A.ctx, plenty)).toBeNull(); // once a day
    const left = fs.readdirSync(dir);
    expect(left.filter((f) => f.startsWith('edit2-'))).toHaveLength(7);
    expect(left).toEqual(expect.arrayContaining([path.basename(file), 'edit2-2020-01-09.tar.gz', 'my-own-copy.tar.gz']));

    // The steps in DEPLOYMENT.md.
    const restored = path.join(dataDir, 'restored');
    fs.mkdirSync(path.join(restored, 'pglite'), { recursive: true });
    fs.copyFileSync(file, path.join(restored, 'backup.tar.gz'));
    execFileSync('tar', ['-xzf', '../backup.tar.gz'], { cwd: path.join(restored, 'pglite') });
    const db = await openDb('', restored);
    try { expect(await db.query(`SELECT email FROM users WHERE email='keeper@example.com'`)).toHaveLength(1); } finally { await db.close(); }
  }, 120_000);
});

describe('a forgotten password', () => {
  const launch = path.resolve(__dirname, '../../../scripts/launch.mjs');
  const newCode = (email: string) => /Code: ([\w-]{16})/.exec(execFileSync(process.execPath, [launch, 'reset-password', email], { env: { ...process.env, DATA_DIR: dataDir }, encoding: 'utf8' }))![1]!;
  const reset = (email: string, code: string, password = 'a new long password') => A.app.inject({ method: 'POST', url: '/api/auth/reset', headers: H, payload: { email, code, password } });
  const age = (minutes: number) => { const f = resetCodeFile(dataDir); fs.writeFileSync(f, JSON.stringify({ ...JSON.parse(fs.readFileSync(f, 'utf8')), createdAt: Date.now() - minutes * 60_000 })); };

  it('is replaced with the code from the server\'s own computer, once, and every other try gets the same answer', async () => {
    const user = await session(A, 'forgot@example.com');
    await A.ctx.db.query(`INSERT INTO audit_log(user_id, action) SELECT $1, 'auth.login_failed' FROM generate_series(1, 10)`, [user.id]); // locked out by trying
    const failures = [await reset('forgot@example.com', 'anything')]; // nobody asked for a reset
    const code = newCode('Forgot@Example.com');
    expect(fs.readFileSync(resetCodeFile(dataDir), 'utf8')).not.toContain(code);
    expect((await reset('forgot@example.com', code, 'short')).statusCode).toBe(400);
    failures.push(await reset('forgot@example.com', 'wrong'), await reset('keeper@example.com', code)); // another person's account
    expect((await user.call('GET', '/api/auth/me')).status).toBe(200);
    expect((await reset('forgot@example.com', code)).statusCode).toBe(200);
    expect((await user.call('GET', '/api/auth/me')).status).toBe(401); // signed out everywhere
    const login = await A.app.inject({ method: 'POST', url: '/api/auth/login', headers: H, payload: { email: 'forgot@example.com', password: 'a new long password' } });
    expect(login.statusCode, login.body).toBe(200);
    failures.push(await reset('forgot@example.com', code)); // used
    failures.push(await reset('nobody@example.com', newCode('nobody@example.com'))); // no such account
    const late = newCode('forgot@example.com');
    age(31);
    failures.push(await reset('forgot@example.com', late));
    expect(new Set(failures.map((f) => `${f.statusCode} ${f.body}`)).size).toBe(1);
    expect(failures[0]!.statusCode).toBe(400);
  });

  it('stops working after five wrong tries', () => {
    const code = newCode('forgot@example.com');
    for (let i = 0; i < 5; i++) expect(takeResetCode(dataDir, 'forgot@example.com', `wrong ${i}`)).toBe(false);
    expect(fs.existsSync(resetCodeFile(dataDir))).toBe(false);
    expect(takeResetCode(dataDir, 'forgot@example.com', code)).toBe(false);
  });
});
