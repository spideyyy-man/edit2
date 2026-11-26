import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { session, testApp } from './helpers';

let t: Awaited<ReturnType<typeof testApp>>;
beforeAll(async () => { t = await testApp(); });
afterAll(async () => { await t?.cleanup(); });

describe('workspace invitations and roles', () => {
  it('invites by link bound to an email, enforces roles, and revokes access on removal', async () => {
    const owner = await session(t.A, 'owner@example.com');
    const [ws] = (await owner.call('GET', '/api/workspaces')).body as { id: string; role: string; own: boolean }[];
    expect(ws).toMatchObject({ role: 'owner', own: true });
    const project = (await owner.call('POST', '/api/projects', { name: 'Team project' })).body;

    const editorInv = (await owner.call('POST', `/api/workspaces/${ws!.id}/invites`, { email: 'Ed@Example.com', role: 'editor' })).body;
    expect(editorInv.path).toMatch(/^\/invite\/[\w-]{40,}$/);
    const viewerInv = (await owner.call('POST', `/api/workspaces/${ws!.id}/invites`, { email: 'vi@example.com', role: 'viewer' })).body;
    const token = (p: string) => p.split('/').pop()!;

    // the link only works for the invited address
    const stranger = await session(t.A, 'stranger@example.com');
    expect((await stranger.call('GET', `/api/invites/${token(editorInv.path)}`)).body.state).toBe('wrong_account');
    expect((await stranger.call('POST', `/api/invites/${token(editorInv.path)}/accept`)).status).toBe(403);
    expect((await stranger.call('GET', `/api/projects/${project.id}`)).status).toBe(404);
    // non-owners cannot invite
    expect((await stranger.call('POST', `/api/workspaces/${ws!.id}/invites`, { email: 'x@example.com', role: 'editor' })).status).toBe(404);

    const editor = await session(t.A, 'ed@example.com');
    expect((await editor.call('POST', `/api/invites/${token(editorInv.path)}/accept`)).status).toBe(200);
    // single use
    expect((await editor.call('POST', `/api/invites/${token(editorInv.path)}/accept`)).status).toBe(410);
    const listed = (await editor.call('GET', '/api/projects')).body as { id: string; shared_by: string | null; role: string }[];
    expect(listed.find((p) => p.id === project.id)).toMatchObject({ shared_by: 'owner@example.com', role: 'editor' });
    const tl = (await editor.call('GET', `/api/projects/${project.id}/timeline`)).body;
    expect((await editor.call('PUT', `/api/projects/${project.id}/timeline`, { baseRevision: tl.revision, data: tl.data })).status).toBe(200);
    // an editor's new projects go to their own workspace, not the shared one
    const own = (await editor.call('POST', '/api/projects', { name: 'Mine' })).body;
    expect((await owner.call('GET', `/api/projects/${own.id}`)).status).toBe(404);
    // editors cannot manage the team or delete projects
    expect((await editor.call('POST', `/api/workspaces/${ws!.id}/invites`, { email: 'z@example.com', role: 'viewer' })).status).toBe(403);
    expect((await editor.call('DELETE', `/api/projects/${project.id}`)).status).toBe(403);

    const viewer = await session(t.A, 'vi@example.com');
    expect((await viewer.call('POST', `/api/invites/${token(viewerInv.path)}/accept`)).status).toBe(200);
    expect((await viewer.call('GET', `/api/projects/${project.id}/timeline`)).status).toBe(200);
    expect((await viewer.call('PUT', `/api/projects/${project.id}/timeline`, { baseRevision: 99, data: tl.data })).status).toBe(403);

    // owner sees members, changes a role, revokes a pending invite, removes a member
    const team = (await owner.call('GET', `/api/workspaces/${ws!.id}/members`)).body;
    expect(team.members.map((m: { email: string }) => m.email).sort()).toEqual(['ed@example.com', 'owner@example.com', 'vi@example.com']);
    const vid = team.members.find((m: { email: string }) => m.email === 'vi@example.com').id;
    expect((await owner.call('PATCH', `/api/workspaces/${ws!.id}/members/${vid}`, { role: 'editor' })).status).toBe(200);
    expect((await viewer.call('PUT', `/api/projects/${project.id}/timeline`, { baseRevision: tl.revision + 1, data: tl.data })).status).toBe(200);
    const pending = (await owner.call('POST', `/api/workspaces/${ws!.id}/invites`, { email: 'late@example.com', role: 'viewer' })).body;
    expect((await owner.call('DELETE', `/api/workspaces/${ws!.id}/invites/${pending.id}`)).status).toBe(200);
    const late = await session(t.A, 'late@example.com');
    expect((await late.call('POST', `/api/invites/${token(pending.path)}/accept`)).status).toBe(410);
    expect((await owner.call('DELETE', `/api/workspaces/${ws!.id}/members/${editor.id}`)).status).toBe(200);
    expect((await editor.call('GET', `/api/projects/${project.id}`)).status).toBe(404);
    // the owner can't be removed, and members can leave on their own
    expect((await viewer.call('DELETE', `/api/workspaces/${ws!.id}/members/${owner.id}`)).status).toBe(403);
    expect((await owner.call('DELETE', `/api/workspaces/${ws!.id}/members/${owner.id}`)).status).toBe(409);
    expect((await viewer.call('DELETE', `/api/workspaces/${ws!.id}/members/${viewer.id}`)).status).toBe(200);
    expect((await viewer.call('GET', `/api/projects/${project.id}`)).status).toBe(404);
  });
});
