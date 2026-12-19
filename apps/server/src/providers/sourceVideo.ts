import dns from 'node:dns';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import https from 'node:https';
import type { IncomingMessage } from 'node:http';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { Config } from '../config';
import { run, tail } from '../media/ffmpeg';
import { isPrivateHost } from './stock';

/** Brings a long video in from a link (spec 2026-12-19 §2): YouTube through yt-dlp, or an https link to a video file. */
export const MAX_SOURCE_SEC = 3 * 3600;
export type SourceLink = { kind: 'youtube'; id: string } | { kind: 'link'; url: string };
export class SourceError extends Error {}

const YT_HOSTS = new Set(['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be', 'www.youtu.be']);

/** What a pasted link points at. Only the video id of a YouTube link is kept, so nothing else in it ever reaches yt-dlp. */
export function parseSource(raw: string): SourceLink {
  let u: URL;
  try { u = new URL(raw.trim()); } catch { throw new SourceError('That is not a link. Paste a full address that starts with https://'); }
  if (YT_HOSTS.has(u.hostname.toLowerCase())) {
    const id = /(?:^|\.)youtu\.be$/i.test(u.hostname) ? u.pathname.slice(1) : u.searchParams.get('v') ?? /^\/(?:shorts|live|embed)\/([^/]+)/.exec(u.pathname)?.[1] ?? '';
    if (!/^[\w-]{11}$/.test(id)) throw new SourceError('That YouTube link does not point at one video. Open the video and copy its address.');
    return { kind: 'youtube', id };
  }
  if (u.protocol !== 'https:') throw new SourceError('Only https:// links can be imported.');
  if (u.username || u.password || (u.port && u.port !== '443') || isPrivateHost(u.hostname)) throw new SourceError('That address cannot be imported.');
  return { kind: 'link', url: u.toString() };
}

/** Resolves a name to public IPv4 addresses only. The connection uses exactly what was checked, so a name cannot change its address in between. */
const publicLookup: NonNullable<https.RequestOptions['lookup']> = (host, options, cb) => {
  dns.lookup(host, { family: 4, all: true }, (err, found) => {
    const all = (options as { all?: boolean }).all;
    const done = cb as (e: Error | null, a?: unknown, f?: number) => void;
    if (err) return done(err);
    if (!found.length || found.some((a) => isPrivateHost(a.address))) return done(new SourceError('That address cannot be imported.'));
    return all ? done(null, found) : done(null, found[0]!.address, 4);
  });
};

function open(url: string, signal: AbortSignal): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    https.get(url, { lookup: publicLookup, signal, timeout: 30_000, headers: { 'user-agent': 'EDIT2', accept: 'video/*,application/octet-stream' } }, resolve)
      .on('timeout', function (this: { destroy(e: Error): void }) { this.destroy(new SourceError('The site did not answer in time.')); })
      .on('error', reject);
  });
}

/** Downloads a video file to `dest`, checking every redirect and stopping at `maxBytes`. The content is probed later, like any upload. */
export async function downloadLink(url: string, dest: string, maxBytes: number, signal: AbortSignal): Promise<void> {
  let at = url;
  for (let hop = 0; hop <= 5; hop++) {
    const src = parseSource(at); // each hop is held to the same rules as the pasted link
    if (src.kind !== 'link') throw new SourceError('That link leads to a YouTube page. Paste the YouTube address itself.');
    const res = await open(src.url, signal);
    const status = res.statusCode ?? 0;
    if (status >= 300 && status < 400 && res.headers.location) { res.resume(); at = new URL(res.headers.location, src.url).toString(); continue; }
    if (status !== 200) { res.destroy(); throw new SourceError(`The site answered with HTTP ${status}.`); }
    const type = res.headers['content-type'] ?? '';
    if (type && !/^(video\/|application\/octet-stream|binary\/octet-stream)/i.test(type)) { res.destroy(); throw new SourceError('That link is a web page, not a video file. Paste a direct link to the file, or upload it.'); }
    const tooBig = () => new SourceError(`The video is larger than ${Math.round(maxBytes / 1048576)} MB.`);
    if (Number(res.headers['content-length'] ?? 0) > maxBytes) { res.destroy(); throw tooBig(); }
    let size = 0;
    const cap = new Transform({ transform(chunk: Buffer, _e, cb) { size += chunk.length; if (size > maxBytes) cb(tooBig()); else cb(null, chunk); } });
    await pipeline(res, cap, fs.createWriteStream(dest), { signal });
    return;
  }
  throw new SourceError('That link redirects too many times.');
}

let found: { at: number; cmd: string[] | null } | null = null;
/** How to start yt-dlp here: YT_DLP_PATH, the program on PATH, or the Python module. Null when there is none. Looked up again after a minute. */
export async function ytDlpCommand(cfg: Config): Promise<string[] | null> {
  if (found && (found.cmd || Date.now() - found.at < 60_000)) return found.cmd;
  // -P keeps the working folder off Python's module path.
  const tries = cfg.ytDlpPath === 'off' ? [] : cfg.ytDlpPath ? [[cfg.ytDlpPath]] : [['yt-dlp'], ['python', '-P', '-m', 'yt_dlp'], ['python3', '-P', '-m', 'yt_dlp']];
  let cmd: string[] | null = null;
  for (const t of tries) if ((await run(t[0]!, [...t.slice(1), '--version'], { timeoutMs: 30_000 }).catch(() => null))?.code === 0) { cmd = t; break; }
  found = { at: Date.now(), cmd };
  return cmd;
}

export function ytDlpArgs(cfg: Config, id: string, dir: string, maxBytes: number): string[] {
  return [
    '--ignore-config', '--no-plugin-dirs', '--no-cache-dir', '--no-playlist', '--use-extractors', 'youtube', '--default-search', 'error',
    '--js-runtimes', `node:${process.execPath}`, '--socket-timeout', '30', '--match-filters', `!is_live & duration <= ${MAX_SOURCE_SEC}`, '--max-filesize', String(maxBytes),
    '-f', 'bv*[height<=1080][vcodec^=avc1]+ba[ext=m4a]/bv*[height<=1080]+ba/b[height<=1080]', '--merge-output-format', 'mp4', '--encoding', 'utf-8',
    ...(path.isAbsolute(cfg.ffmpeg) ? ['--ffmpeg-location', cfg.ffmpeg] : []),
    '--print', 'after_move:title', '-o', path.join(dir, 'source.%(ext)s'), '--', `https://www.youtube.com/watch?v=${id}`,
  ];
}

export async function downloadYoutube(cfg: Config, id: string, dir: string, maxBytes: number, signal: AbortSignal): Promise<{ file: string; title: string }> {
  const cmd = await ytDlpCommand(cfg);
  if (!cmd) throw new SourceError('YouTube links need yt-dlp on this computer. Install it, or upload the video file instead.');
  const r = await run(cmd[0]!, [...cmd.slice(1), ...ytDlpArgs(cfg, id, dir, maxBytes)], { cwd: dir, signal, timeoutMs: 60 * 60_000 });
  const name = (await fsp.readdir(dir)).find((f) => /^source\.(mp4|mkv|webm)$/.test(f));
  if (r.code !== 0) throw new SourceError(`YouTube did not give the video: ${(/ERROR: (.+)/.exec(r.stderr)?.[1] ?? tail(r.stderr, 200)).slice(0, 300)}`);
  // A video the filters refuse ends without an error and without a file.
  if (!name) throw new SourceError(`That video is live, longer than ${MAX_SOURCE_SEC / 3600} hours, or larger than ${Math.round(maxBytes / 1048576)} MB.`);
  return { file: path.join(dir, name), title: r.stdout.trim().split('\n').pop()?.trim() || 'YouTube video' };
}
