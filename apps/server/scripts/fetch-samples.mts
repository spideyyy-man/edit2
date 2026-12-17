/**
 * Download the instrument sample banks the film crew's composer plays (spec 5.6) into cfg.samplesDir.
 *
 *   npx tsx apps/server/scripts/fetch-samples.mts [all | freepats karoryfer salamander vcsl vsco2ce ...]
 *
 * Each pack is a tar from lemo-opuscar's "assets" GitHub release (CC0 / CC-BY sample libraries). Per pack: check
 * free disk (2.2 x the pack size), download with resume, verify sha256, unpack to <samplesDir>/<lib>/, and merge
 * the pack's index.json into <samplesDir>/index.json. Any failure exits non-zero with the reason.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { loadConfig } from '../src/config';

// Sizes and hashes copied from lemo-opuscar tools/assets.json (the data tools/fetch.sh reads), commit 143f387.
const REPO = 'lemomo-ai/lemo-opuscar';
const TAG = 'assets';
const PACKS: Record<string, { size: number; sha256: string }> = {
  freepats: { size: 415959040, sha256: 'ae73707a7c88c8b985cedead751ff52ff8bfcaa3a48fa07ca6f45c0c6da00c83' },
  karoryfer: { size: 77772800, sha256: 'b72822ac2f6569ed33b376448784d542bf039478fbf521db0c4bdc7ee766cac4' },
  salamander: { size: 229150720, sha256: '7c6a543de04daf6fdd7337ae08bf0484bec2a78b902ca80748bca927f42e189c' },
  vcsl: { size: 284682240, sha256: '3ed8f753500e629485e323fc7f883b35aca6a77a1ab04522d1d47037d503f6e1' },
  vsco2ce: { size: 413911040, sha256: '231297103cb4a3123707ddb7b284e5ea3aed0b8d77c0b891360b4d3efe8b586f' },
};
/** Where the tars keep the files: core/audio/instruments/<lib>/..., plus index.json beside the libraries. */
const PREFIX = 'core/audio/instruments/';

function fail(msg: string): never {
  console.error(`x ${msg}`);
  process.exit(1);
}

async function sha256(file: string): Promise<string> {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file)) h.update(chunk);
  return h.digest('hex');
}

/** Download `url` to `tmp`, continuing a partial file with a Range request; up to 3 retries. */
async function download(url: string, tmp: string, size: number): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    let have = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0;
    if (have > size) { fs.rmSync(tmp); have = 0; }
    if (have === size) return;
    console.log(`> ${path.basename(url)} (${(size / 1e6).toFixed(0)} MB)${have ? `, resuming at ${(have / 1e6).toFixed(0)} MB` : ''}`);
    try {
      const res = await fetch(url, { headers: have ? { Range: `bytes=${have}-` } : {}, signal: AbortSignal.timeout(30 * 60_000) });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const append = have > 0 && res.status === 206; // a server that ignores Range sends everything again
      let done = append ? have : 0;
      let lastLog = 0;
      const body = Readable.fromWeb(res.body as never);
      body.on('data', (c: Buffer) => {
        done += c.length;
        if (Date.now() - lastLog > 5000) { lastLog = Date.now(); console.log(`  ${((done / size) * 100).toFixed(1)} %`); }
      });
      await pipeline(body, fs.createWriteStream(tmp, { flags: append ? 'a' : 'w' }));
      return;
    } catch (e) {
      if (attempt >= 3) fail(`download of ${path.basename(url)} failed (${(e as Error).message}); run the same command again to resume`);
      console.warn(`  download interrupted (${(e as Error).message}), retrying`);
    }
  }
}

// Runs in `cwd` with relative paths: GNU tar (Git for Windows) reads "D:" in an absolute path as a remote host.
function tar(cwd: string, args: string[], opts: { capture?: boolean } = {}): string {
  const r = spawnSync('tar', args, { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', opts.capture ? 'pipe' : 'inherit', 'inherit'] });
  if (r.error || r.status !== 0) fail(`tar ${args[0]} failed${r.error ? `: ${r.error.message}` : ` (exit ${r.status})`}`);
  return r.stdout ?? '';
}

async function fetchPack(lib: string, samplesDir: string): Promise<void> {
  const pack = PACKS[lib];
  const marker = path.join(samplesDir, lib, '.fetched');
  if (fs.existsSync(marker) && fs.readFileSync(marker, 'utf8').trim() === pack.sha256) {
    console.log(`= ${lib} already installed`);
    return;
  }
  const tmp = path.join(samplesDir, '.download', `instruments-${lib}.tar.download`);
  fs.mkdirSync(path.dirname(tmp), { recursive: true });
  const partial = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0;
  const need = Math.ceil(pack.size * 2.2) - partial;
  const free = fs.statfsSync(samplesDir).bavail * fs.statfsSync(samplesDir).bsize;
  if (free < need) fail(`not enough disk space for ${lib}: needs about ${(need / 1e9).toFixed(1)} GB free in ${samplesDir}, ${(free / 1e9).toFixed(1)} GB available`);

  await download(`https://github.com/${REPO}/releases/download/${TAG}/instruments-${lib}.tar`, tmp, pack.size);
  const got = await sha256(tmp);
  if (got !== pack.sha256) {
    fs.rmSync(tmp);
    fail(`checksum mismatch for ${lib} (expected ${pack.sha256}, got ${got}); the release pack changed or the download is corrupt, retry once`);
  }

  const rel = path.relative(samplesDir, tmp).split(path.sep).join('/');
  // Refuse any member outside core/audio/instruments/ (bsdtar also refuses absolute and ".." paths).
  const members = tar(samplesDir, ['-tf', rel], { capture: true }).split(/\r?\n/).filter(Boolean);
  const bad = members.find((m) => !m.startsWith(PREFIX));
  if (bad) fail(`${lib} pack contains an unexpected entry (${bad}); nothing was unpacked`);

  fs.mkdirSync(samplesDir, { recursive: true });
  tar(samplesDir, ['-xf', rel, '--strip-components=3', '--exclude', `${PREFIX}index.json`]);
  if (members.includes(`${PREFIX}index.json`)) {
    const file = path.join(samplesDir, 'index.json');
    const merged = { ...(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}), ...JSON.parse(tar(samplesDir, ['-xOf', rel, `${PREFIX}index.json`], { capture: true })) };
    fs.writeFileSync(file, JSON.stringify(merged));
  }
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, pack.sha256);
  fs.rmSync(tmp);
  console.log(`+ ${lib}`);
}

const cfg = loadConfig();
const args = process.argv.slice(2);
const libs = args.length === 0 || args.includes('all') ? Object.keys(PACKS) : args;
const unknown = libs.filter((l) => !PACKS[l]);
if (unknown.length) fail(`unknown librar${unknown.length > 1 ? 'ies' : 'y'}: ${unknown.join(', ')} (choose from: all ${Object.keys(PACKS).join(' ')})`);
fs.mkdirSync(cfg.samplesDir, { recursive: true });
console.log(`samples folder: ${cfg.samplesDir}`);
for (const lib of libs) await fetchPack(lib, cfg.samplesDir);
try { fs.rmdirSync(path.join(cfg.samplesDir, '.download')); } catch { /* still holds a partial download */ }
