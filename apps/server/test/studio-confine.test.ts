import { afterAll, beforeAll, expect, it } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { confined } from '../studio/helper.mjs';

// What HyperFrames may reach while it opens worker-written pages. A stand-in CLI does what HyperFrames does: read files, serve a page, fetch, start Chrome.
let root: string;
beforeAll(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'studio confine '))); });
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const CLI = `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
const tried = async (f) => { try { return await f(); } catch (e) { return 'blocked'; } };
const get = (url) => tried(async () => (await fetch(url)).text());
const srv = http.createServer((q, r) => r.end('own')).listen(0, undefined);
await new Promise((d) => srv.once('listening', d));
const { port, address } = srv.address();
const childArgs = (args) => new Promise((d) => { let o = ''; const c = spawn(process.execPath, ['-p', 'process.argv.slice(1).join(" ")', '--', ...args]); c.stdout.on('data', (x) => (o += x)); c.on('close', () => d(o)); });
const [, , secret, foreign] = process.argv;
console.log(JSON.stringify({
  address, inside: await tried(() => fs.readFileSync('page.html', 'utf8')), outside: await tried(() => fs.readFileSync(secret, 'utf8')), copied: await tried(() => (fs.copyFileSync(secret, 'copy.txt'), 'copied')),
  own: await get('http://127.0.0.1:' + port), foreign: await get(foreign), plain: await childArgs(['x']),
}));
srv.close(); srv.closeAllConnections();
`;

it('keeps HyperFrames to the job folder and to its own ports, and starts Chrome with no other way out', async () => {
  const job = path.join(root, 'job 1'), cli = path.join(root, 'pkgs', 'hyperframes', 'dist', 'cli.mjs'), secret = path.join(root, 'secret.txt');
  for (const d of [job, path.dirname(cli)]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(job, 'page.html'), 'page');
  fs.writeFileSync(secret, 'dummy');
  fs.writeFileSync(cli, CLI);
  let hits = 0;
  const srv = http.createServer((_q, r) => { hits++; r.end('foreign'); }).listen(0, '127.0.0.1');
  await new Promise((d) => srv.once('listening', d));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/`;
  const c = confined(cli, job);
  try {
    const run = (args: string[]) => new Promise<string>((done) => {
      let out = '';
      const p = spawn(process.execPath, args, { cwd: job, env: { ...process.env, ...c.env } });
      p.stdout.on('data', (d) => { out += d; });
      p.stderr.on('data', (d) => { out += d; });
      p.on('close', () => done(out));
    });
    const r = JSON.parse(await run([cli, secret, url]));
    expect(r).toMatchObject({ address: '127.0.0.1', inside: 'page', outside: 'blocked', copied: 'blocked', own: 'own', foreign: 'blocked' });
    expect(r.plain.trim()).toBe('x'); // only a browser's arguments are changed
    expect(hits).toBe(0);
    // A browser is known by its profile folder; node stands in for it, and prints what it was given.
    const chrome = await run(['--input-type=module', '-e', `import { spawn } from 'node:child_process'; import http from 'node:http';
      const s = http.createServer().listen(0, '127.0.0.1', () => { const p = s.address().port;
        const c = spawn(process.execPath, ['--user-data-dir=x'], { stdio: 'ignore' }); console.log(JSON.stringify({ p, args: c.spawnargs })); c.on('close', () => s.close()); });`]);
    const { p, args } = JSON.parse(chrome);
    expect(args).toEqual(expect.arrayContaining(['--proxy-server=http://127.0.0.1:9', `--proxy-bypass-list=<-loopback>;127.0.0.1:${p};localhost:${p}`, '--force-webrtc-ip-handling-policy=disable_non_proxied_udp']));
  } finally { c.done(); srv.close(); }
  expect(fs.existsSync(c.env.TEMP!)).toBe(false);
}, 60_000);
