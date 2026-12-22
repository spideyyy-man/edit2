import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import { PermanentError, type JobContext } from '../jobs';
import type { Storage } from '../storage';
import type { Pack } from './cloud';

/**
 * Rendering on the person's own claude.ai task (design 2026-12-20, part 2). The files go to a storage bucket, the task is
 * started once through its API trigger, cloud/render-job.mjs renders there, and the result file in the bucket is the only
 * thing believed. Links to files and the task's token are secrets: never logged.
 */

/** The task's start request and the limits of one render. An object, so tests can stand in for it. */
export const trigger = {
  fetch: (url: string, init: RequestInit) => fetch(url, init),
  pollMs: 10_000,
  startMs: 10 * 60_000,
  maxBytes: 12 * 1024 ** 3, // the task's machine has 30 GB of disk, for the media, the film and the system
};

const MAX_RESULT = 64 * 1024; // the script keeps 2,000 characters of log
const Result = z.object({ ok: z.boolean(), code: z.number().nullable(), log: z.string() });

/** The result file comes from a machine that runs a model: size, shape and text are all checked. */
async function readResult(bucket: Storage, key: string): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of await bucket.read(key)) {
    size += (chunk as Buffer).length;
    if (size > MAX_RESULT) return '';
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseResult(text: string): z.infer<typeof Result> {
  try { return Result.parse(JSON.parse(text)); } catch { throw new PermanentError('The result your claude.ai task sent back could not be read.'); }
}

const plain = (log: string) => log.replace(/https?:\/\/\S+/g, '[link]').replace(/[\p{Cc}\p{Cf}]+/gu, ' ').slice(-300).trim();

/** Starts the task. Returns the session's address, or '' when there is none to show. Throws only on a definite refusal. */
async function start(jc: Pick<JobContext, 'signal' | 'log'>, task: { url: string; token: string }, ticket: string): Promise<string> {
  const unsure = (why: string) => jc.log(`Cloud render: ${why}. Waiting to see whether your task starts anyway.`, 'warn').then(() => '');
  let res: Response;
  try {
    res = await trigger.fetch(task.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([jc.signal, AbortSignal.timeout(60_000)]),
      headers: { authorization: `Bearer ${task.token}`, 'anthropic-version': '2026-10-21', 'content-type': 'application/json' },
      body: JSON.stringify({ text: ticket }),
    });
  } catch (e) {
    if (jc.signal.aborted) throw e;
    return unsure(`the start request got no answer (${(e as Error).name})`); // the message could quote the token
  }
  if (res.ok) {
    const url = ((await res.json().catch(() => null)) as { claude_code_session_url?: unknown } | null)?.claude_code_session_url;
    if (typeof url !== 'string' || !/^https:\/\/claude\.ai\/[\x21-\x7e]{1,200}$/.test(url)) return '';
    await jc.log(`Cloud render: your task's session is ${url}`);
    return url;
  }
  await res.body?.cancel().catch(() => {});
  if (res.status === 401) throw new PermanentError('The claude.ai task no longer accepts its token. Connect it again in Settings, under "Your Claude".');
  if (res.status === 404) throw new PermanentError('The claude.ai task was not found. Connect it again in Settings, under "Your Claude".');
  if (res.status === 429) {
    const seconds = Number(res.headers.get('retry-after'));
    throw new PermanentError(`Your claude.ai task has been started too often. Try again ${seconds > 0 ? `in ${Math.ceil(seconds / 60)} minutes` : 'later'}.`);
  }
  if (res.status === 400 || res.status === 403) throw new PermanentError(`claude.ai would not start the task (HTTP ${res.status}). Check that it is switched on at claude.ai/code/routines.`);
  return unsure(`the start request answered HTTP ${res.status}`);
}

/**
 * Renders `pack` on the person's task and leaves the film at `outAbs`. The pack's files are moved away. A warning the
 * person must see is added to `pack.warnings`.
 */
export async function renderInTask(
  jc: Pick<JobContext, 'job' | 'signal' | 'log' | 'progress'>, task: { url: string; token: string }, bucket: Storage, pack: Pack, outAbs: string,
): Promise<void> {
  let bytes = 0;
  for (const f of pack.files) bytes += (await fsp.stat(f.path)).size;
  if (bytes > trigger.maxBytes) throw new PermanentError('This film uses more than 12 GB of media, too much for the cloud task\'s machine. Render this one on this computer.');

  const prefix = `cloud/${crypto.randomUUID()}`;
  const link = (key: string, contentType = 'application/octet-stream') => bucket.signedUrl!(`${prefix}/${key}`, { contentType });
  try {
    await jc.log(`Cloud render: sending ${pack.sent} media file${pack.sent === 1 ? '' : 's'} to the storage bucket, for your claude.ai task to render.`);
    // Numbered keys: storage keys are lower case only. The file list holds the real names.
    const files: { name: string; url: string }[] = [];
    for (const [i, f] of pack.files.entries()) {
      jc.signal.throwIfAborted();
      await bucket.putFile(`${prefix}/${i}`, f.path);
      files.push({ name: f.name, url: await link(String(i)) });
    }
    const note = `${outAbs}.manifest.json`;
    await fsp.writeFile(note, JSON.stringify({
      v: 1, files, args: pack.args,
      started: await bucket.uploadUrl!(`${prefix}/started`), out: await bucket.uploadUrl!(`${prefix}/out`), result: await bucket.uploadUrl!(`${prefix}/result`),
    }), 'utf8');
    await bucket.putFile(`${prefix}/manifest`, note);
    await jc.progress(0.3);

    const list = await link('manifest', 'application/json');
    // The ticket, in the form the script checks: the file list's link, and a check of it against miscopying.
    const ticket = `${Buffer.from(list).toString('base64url')}.${crypto.createHash('sha256').update(list).digest('hex').slice(0, 8)}`;
    jc.signal.throwIfAborted();
    // One start per job: from here on a failure is permanent, so that a retry does not spend the person's plan again.
    try {
      const session = await start(jc, task, ticket);
      await follow(jc, bucket, prefix, session, new URL(list).host, outAbs);
    } catch (e) {
      if (jc.signal.aborted || e instanceof PermanentError) throw e;
      throw new PermanentError((e as Error).message);
    }
  } finally {
    // Without the job's signal: a cancelled export must still clean up. The script stops when the file list is gone.
    await bucket.remove(prefix).catch(async (e: Error) => {
      const warning = `The files of this render could not be deleted from the storage bucket. Delete ${prefix}/ there.`;
      pack.warnings.push(warning);
      await jc.log(`${warning} ${e.message}`, 'error');
    });
  }
}

/** Waits for the task's result file, then fetches the film. */
async function follow(jc: Pick<JobContext, 'signal' | 'log' | 'progress'>, bucket: Storage, prefix: string, session: string, host: string, outAbs: string): Promise<void> {
  const seeIt = session ? ` See what happened: ${session}` : '';
  const asked = Date.now();
  let started = false, text: string;
  for (let misses = 0; ;) {
    await sleep(trigger.pollMs, undefined, { signal: jc.signal });
    try {
      if (await bucket.exists(`${prefix}/result`)) { text = await readResult(bucket, `${prefix}/result`); break; }
      if (!started && (started = await bucket.exists(`${prefix}/started`))) await jc.log('Cloud render: your task is rendering.');
      misses = 0;
    } catch (e) {
      if (jc.signal.aborted || ++misses >= 6) throw e; // a short network drop does not lose the render
      continue;
    }
    if (!started && Date.now() - asked > trigger.startMs) {
      throw new PermanentError(`Your claude.ai task did not start the render in time. In the task's environment, add ${host} under Allowed domains.${seeIt}`);
    }
  }
  const result = parseResult(text);
  if (!result.ok) throw new PermanentError(`Your claude.ai task could not render the film: ${plain(result.log)}`);
  await jc.progress(0.8);
  await pipeline(await bucket.read(`${prefix}/out`), fs.createWriteStream(outAbs), { signal: jc.signal });
}
