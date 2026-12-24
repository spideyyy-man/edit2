import { beforeEach, expect, it, vi } from 'vitest';
import type { Timeline } from '@cutroom/shared';
import { saveFirst, signedIn, useEditor } from './store';

// The stand-in server keeps one timeline and refuses a save made from an older revision, like the real one.
const doc = (n: number) => ({ n }) as unknown as Timeline;
let server: { revision: number; data: Timeline };
let puts: number[];
let hold: Promise<void> | null;
let status: number;

const reply = (code: number, body: unknown) => new Response(JSON.stringify(body), { status: code });
beforeEach(() => {
  server = { revision: 1, data: doc(0) }; puts = []; hold = null; status = 200;
  useEditor.getState().reset();
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    if (init.method !== 'PUT') return reply(200, server);
    const b = JSON.parse(String(init.body)) as { baseRevision: number; data: Timeline };
    puts.push(b.baseRevision);
    await hold;
    if (status !== 200) return reply(status, { error: 'No' });
    if (b.baseRevision !== server.revision) return reply(409, { error: 'Changed elsewhere' });
    server = { revision: server.revision + 1, data: b.data };
    return reply(200, { revision: server.revision });
  });
});
const s = () => useEditor.getState();

it('saves one at a time, so an edit made during a slow save is not taken for a conflict', async () => {
  await s().load('p');
  let release = () => {};
  hold = new Promise((r) => { release = r; });
  s().apply(() => doc(1));
  const first = s().flush();
  s().apply(() => doc(2));
  const second = s().flush();
  expect(puts).toEqual([1]);
  release();
  await Promise.all([first, second]);
  expect(puts).toEqual([1, 2]);
  expect(s().saveState).toBe('saved');
  expect(server.data).toEqual(doc(2));
});

it('shows a change made elsewhere when the page opens again, but never over unsaved edits', async () => {
  await s().load('p');
  server = { revision: 5, data: doc(5) };
  await s().load('p');
  expect([s().revision, s().tl]).toEqual([5, doc(5)]);
  s().apply(() => doc(6));
  server = { revision: 7, data: doc(7) };
  await s().load('p');
  expect(s().tl).toEqual(doc(6));
});

it('makes one undo step of quick changes to the same thing', async () => {
  await s().load('p');
  s().apply(() => doc(1), 'gain');
  s().apply(() => doc(2), 'gain');
  s().apply(() => doc(3), 'pan');
  expect(s().past).toEqual([doc(0), doc(2)]);
});

it('stops what would replace the timeline when the edits before it could not be saved', async () => {
  await s().load('p');
  s().apply(() => doc(1));
  status = 500;
  await expect(saveFirst()).rejects.toThrow('not saved yet');
  expect(s().tl).toEqual(doc(1));
  status = 200;
  await saveFirst();
  expect(server.data).toEqual(doc(1));
});

it('keeps waiting edits for the same person, and drops them for another one', async () => {
  signedIn('a');
  await s().load('p');
  s().apply(() => doc(1));
  expect(signedIn('a')).toBe(false);
  expect(s().tl).toEqual(doc(1));
  expect(signedIn('b')).toBe(true);
  expect(s().tl).toBeNull();
});
