import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect } from 'vitest';
import { loadConfig, type Config } from '../src/config';
import { buildApp, type App } from '../src/app';
import { planProductionStages } from '../src/ai/production/stages';
import type { StageDef } from '../src/ai/production/engine';
import type { IntakeResult } from '../src/ai/intake';

export const H = { 'x-requested-with': 'cutroom' };

/** App on a throwaway data dir with embedded Postgres; the worker is driven manually via drain(). */
export async function testApp(overrides: Partial<Config> = {}): Promise<{ A: App; dataDir: string; cleanup: () => Promise<void> }> {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutroom-test-'));
  const A = await buildApp(loadConfig({
    env: 'test', databaseUrl: '', dataDir, storageDir: path.join(dataDir, 'storage'), tmpDir: path.join(dataDir, 'tmp'),
    openaiApiKey: '', anthropicApiKey: '', whisperPython: '', kokoroPython: '', stageMinFreeMb: 0, ...overrides, // 0: tests must not depend on this machine's free RAM
  }), { startWorker: true });
  await A.worker!.stop();
  (A.worker as unknown as { stopped: boolean }).stopped = false;
  return { A, dataDir, cleanup: async () => { await A.close(); fs.rmSync(dataDir, { recursive: true, force: true }); } };
}

export async function session(A: App, email: string) {
  const r = await A.app.inject({ method: 'POST', url: '/api/auth/register', headers: H, payload: { email, password: 'correct horse battery' } });
  expect(r.statusCode, r.body).toBe(200);
  const cookie = `sid=${/sid=([^;]+)/.exec(String(r.headers['set-cookie']))![1]}`;
  const call = async (method: string, url: string, payload?: unknown, headers: Record<string, string> = {}) => {
    const res = await A.app.inject({ method: method as 'GET', url, headers: { ...H, cookie, ...headers }, payload: payload as object });
    return { status: res.statusCode, body: res.headers['content-type']?.toString().includes('json') ? res.json() : res.body, raw: res };
  };
  return { cookie, call, id: (r.json() as { id: string }).id };
}

/**
 * The stage plan an idea_only production had before the film crew (12 stages, no `engine` in its config), for tests of
 * today's idea path. Titles, kinds and approvals come from the real planner: the crew plan supplies the stages both
 * recipes share, a video_only plan supplies music, graphics, captions and compose.
 */
export function legacyIdeaOnlyStages(intake: IntakeResult): StageDef[] {
  // A later entry wins in a Map: the video_only plan goes first so the idea plan's concept and voiceover (which apply) win.
  const pool = new Map([...planProductionStages({ ...intake, scenario: 'video_only' }), ...planProductionStages(intake)].map((d) => [d.key, d]));
  const keys = ['concept', 'script', 'storyboard', 'voiceover', 'visuals', 'music', 'graphics', 'captions', 'sound', 'compose', 'qc', 'export'];
  let prev: string | null = null;
  return keys.map((key) => {
    const d = { ...pool.get(key)!, dependsOn: prev ? [prev] : [] };
    if (d.applies) prev = key;
    return d;
  });
}

export function multipart(files: { path: string; name?: string }[], fields: Record<string, string> = {}) {
  const boundary = '----cutroomtest' + Math.random().toString(36).slice(2);
  const parts: Buffer[] = [];
  for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const f of files)
    parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${f.name ?? path.basename(f.path)}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      fs.readFileSync(f.path), Buffer.from('\r\n'));
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(parts), headers: { ...H, 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

/** Uploads a file through the resumable API in `chunk`-byte pieces. Returns the complete response. */
export async function resumableUpload(call: Awaited<ReturnType<typeof session>>['call'], projectId: string, file: string, chunk: number) {
  const size = fs.statSync(file).size;
  const created = await call('POST', `/api/projects/${projectId}/uploads`, { name: path.basename(file), size });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const fd = fs.openSync(file, 'r');
  try {
    for (let off = 0; off < size; off += chunk) {
      const buf = Buffer.alloc(Math.min(chunk, size - off));
      fs.readSync(fd, buf, 0, buf.length, off);
      const r = await call('PUT', `/api/uploads/${created.body.id}?offset=${off}`, buf, { 'content-type': 'application/octet-stream' });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
    }
  } finally {
    fs.closeSync(fd);
  }
  return { id: created.body.id as string, complete: await call('POST', `/api/uploads/${created.body.id}/complete`) };
}
