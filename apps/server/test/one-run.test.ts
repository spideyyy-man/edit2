import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { localToolsPath } from '../src/config';

// Setup on any computer (scripts/setup.mjs): what it downloads is pinned, a bad or cut-off download is never used,
// and the server finds what it installed. one-run.yml runs the whole of it on clean machines.
const setupFile = pathToFileURL(path.resolve(__dirname, '../../../scripts/setup.mjs')).href;
const { FILES, VOICE_FILES, download } = await import(setupFile);

const body = crypto.randomBytes(200_000);
const sha256 = crypto.createHash('sha256').update(body).digest('hex');
let server: http.Server, url: string, dir: string;
let ranges: (string | undefined)[] = [];

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit2 one run ')); // a space, as in many people's folders
  server = http.createServer((req, res) => {
    ranges.push(req.headers.range);
    const from = Number(/bytes=(\d+)-/.exec(req.headers.range ?? '')?.[1] ?? 0);
    if (from >= body.length) return void res.writeHead(416).end();
    res.writeHead(from ? 206 : 200, { 'Content-Length': body.length - from }).end(body.subarray(from));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/tool.bin`;
});
afterAll(() => { server.close(); fs.rmSync(dir, { recursive: true, force: true }); });

describe('setup downloads', () => {
  it('are pinned by sha256 and come over https, for every system', () => {
    const systems = ['win32-x64', 'win32-arm64', 'linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64'];
    for (const tool of Object.values(FILES) as Record<string, unknown[]>[]) expect(Object.keys(tool).sort()).toEqual([...systems].sort());
    const all = [...Object.values(FILES).flatMap((t) => Object.values(t as object).flat()), ...VOICE_FILES] as { url: string; sha256: string }[];
    for (const f of all) {
      expect(f.url).toMatch(/^https:\/\//);
      expect(f.url).not.toMatch(/latest/);
      expect(f.sha256).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('go on from where a cut-off download stopped', async () => {
    const dest = path.join(dir, 'resumed.bin');
    fs.writeFileSync(`${dest}.part`, body.subarray(0, 50_000));
    ranges = [];
    await download({ url, sha256 }, dest);
    expect(ranges).toEqual(['bytes=50000-']);
    expect(fs.readFileSync(dest).equals(body)).toBe(true);
    expect(fs.existsSync(`${dest}.part`)).toBe(false);
  });

  it('start over when what was there is wrong', async () => {
    const dest = path.join(dir, 'corrupt.bin');
    fs.writeFileSync(`${dest}.part`, Buffer.alloc(50_000));
    await download({ url, sha256 }, dest, 2);
    expect(fs.readFileSync(dest).equals(body)).toBe(true);
  });

  it('leave nothing behind when the file is not the published one', async () => {
    const dest = path.join(dir, 'wrong.bin');
    await expect(download({ url, sha256: '0'.repeat(64) }, dest, 1)).rejects.toThrow(/checksum/);
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('wrong'))).toEqual([]);
  });
});

describe('localToolsPath', () => {
  it('puts setup\'s tools before PATH, Claude Code after it, and adds nothing twice', () => {
    const base = path.join(dir, 'app'), home = path.join(dir, 'home');
    const claude = path.join(base, '.tools/claude/node_modules', process.platform === 'win32' ? '@anthropic-ai/claude-code/bin' : '.bin');
    expect(localToolsPath(base, 'one', home)).toBe('one'); // nothing installed
    for (const d of [path.join(base, '.tools/ffmpeg'), claude, path.join(home, '.local/bin')]) fs.mkdirSync(d, { recursive: true });
    const once = localToolsPath(base, 'one', home);
    expect(once.split(path.delimiter)).toEqual([path.join(base, '.tools/ffmpeg'), 'one', path.join(home, '.local/bin'), claude]);
    expect(localToolsPath(base, once, home)).toBe(once);
  });
});
