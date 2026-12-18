import fs from 'node:fs';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { H, session, testApp } from './helpers';

// Client review and delivery (spec §3c, M3c): a public, expiring link to the finished film; the client's answer lands in the
// production's history; the team records where the film went.

let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => { t = await testApp(); });
afterAll(async () => { await t?.cleanup(); });

const pub = (method: 'GET' | 'POST', url: string, payload?: object) => t.A.app.inject({ method, url, headers: H, payload });

describe('client review links', () => {
  it('shows the finished film to anyone with the link, records their answer, and stops when withdrawn', async () => {
    const owner = await session(t.A, 'studio@example.com');
    const project = (await owner.call('POST', '/api/projects', { name: 'Launch film' })).body as { id: string };
    const db = t.A.ctx.db;
    const [prod] = await db.query<{ id: string }>(`INSERT INTO productions(project_id, title, scenario) VALUES ($1,'Launch film','idea_only') RETURNING id`, [project.id]);
    const pid = prod!.id;

    // No finished export yet: nothing to review or deliver.
    expect((await owner.call('POST', `/api/productions/${pid}/review-links`)).status).toBe(409);
    expect((await owner.call('GET', `/api/productions/${pid}/review`)).body.finalExportId).toBeNull();

    const key = `exports/${project.id}/film.mp4`;
    fs.mkdirSync(path.dirname(path.join(t.A.ctx.storage.root, key)), { recursive: true });
    fs.writeFileSync(path.join(t.A.ctx.storage.root, key), 'not really an mp4, but served as one');
    await db.query(`INSERT INTO exports(project_id, settings, timeline_revision, status, storage_key, probe) VALUES ($1,'{"preview":true}',1,'succeeded','x',NULL)`, [project.id]);
    expect((await owner.call('GET', `/api/productions/${pid}/review`)).body.finalExportId).toBeNull(); // a preview is not the film
    await db.query(`INSERT INTO exports(project_id, settings, timeline_revision, status, storage_key, probe) VALUES ($1,'{}',1,'succeeded',$2,'{"duration":12,"width":1080,"height":1920}')`, [project.id, key]);

    const link = (await owner.call('POST', `/api/productions/${pid}/review-links`)).body as { id: string; path: string };
    expect(link.path).toMatch(/^\/review\/[\w-]{30,}$/);
    const token = link.path.split('/').pop()!;
    const [row] = await db.query<{ token_hash: string }>('SELECT token_hash FROM review_links WHERE id=$1', [link.id]);
    expect(row!.token_hash).not.toContain(token); // only the hash is kept

    const view = (await pub('GET', `/api/review/${token}`)).json();
    expect(view).toMatchObject({ title: 'Launch film', film: { duration: 12, width: 1080, height: 1920 }, decision: null });
    const film = await pub('GET', `/api/review/${token}/film`);
    expect(film.statusCode).toBe(200);
    expect(film.body).toContain('served as one');
    expect((await pub('GET', `/api/review/${'x'.repeat(32)}`)).statusCode).toBe(404);

    // Asking for changes needs a comment; the answer goes into the production's history under the client's name.
    expect((await pub('POST', `/api/review/${token}/decision`, { decision: 'changes', name: 'Dana' })).statusCode).toBe(400);
    expect((await pub('POST', `/api/review/${token}/decision`, { decision: 'changes', name: 'Dana', comment: 'Shorter intro' })).statusCode).toBe(200);
    expect((await pub('GET', `/api/review/${token}`)).json().decision).toMatchObject({ decision: 'changes', by: 'Dana', note: 'Shorter intro' });
    const events = await db.query<{ message: string }>('SELECT message FROM production_events WHERE production_id=$1', [pid]);
    expect(events.map((e) => e.message)).toContain('Dana asked for changes on the review link: "Shorter intro"');

    // Another workspace cannot see or make this production's links.
    const other = await session(t.A, 'other@example.com');
    expect((await other.call('GET', `/api/productions/${pid}/review`)).status).toBe(404);
    expect((await other.call('POST', `/api/productions/${pid}/review-links`)).status).toBe(404);

    // Delivered, then withdrawn: the link stops working at once.
    const delivered = (await owner.call('POST', `/api/productions/${pid}/delivered`, { to: 'Acme' })).body;
    expect(delivered.delivered).toMatchObject({ to: 'Acme', by: 'studio@example.com' });
    expect((await owner.call('DELETE', `/api/productions/${pid}/review-links/${link.id}`)).status).toBe(200);
    expect((await pub('GET', `/api/review/${token}`)).statusCode).toBe(404);
    expect((await pub('GET', `/api/review/${token}/film`)).statusCode).toBe(404);
    const state = (await owner.call('GET', `/api/productions/${pid}/review`)).body;
    expect(state.links[0]).toMatchObject({ live: false, decision: 'changes' });
    expect(state.delivered).toMatchObject({ to: 'Acme' });
  });

  it('stops working after it expires', async () => {
    const owner = await session(t.A, 'expiry@example.com');
    const project = (await owner.call('POST', '/api/projects', { name: 'Old film' })).body as { id: string };
    const db = t.A.ctx.db;
    const [prod] = await db.query<{ id: string }>(`INSERT INTO productions(project_id, title, scenario) VALUES ($1,'Old film','idea_only') RETURNING id`, [project.id]);
    await db.query(`INSERT INTO exports(project_id, settings, timeline_revision, status, storage_key) VALUES ($1,'{}',1,'succeeded','exports/x.mp4')`, [project.id]);
    const link = (await owner.call('POST', `/api/productions/${prod!.id}/review-links`)).body as { id: string; path: string };
    await db.query(`UPDATE review_links SET expires_at = now() - interval '1 minute' WHERE id=$1`, [link.id]);
    expect((await pub('GET', `/api/review/${link.path.split('/').pop()}`)).statusCode).toBe(404);
  });
});
