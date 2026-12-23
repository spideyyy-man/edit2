import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import {
  DeleteObjectsCommand, GetObjectCommand, HeadObjectCommand, ListObjectsV2Command, PutObjectCommand, S3Client, type S3ClientConfig,
} from '@aws-sdk/client-s3';
import { Upload } from '@aws-sdk/lib-storage';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';

/**
 * Object storage. Keys are server-generated only ("projects/<uuid>/assets/<uuid>/original.mp4").
 * Media tools need local files, so every adapter has a local working directory (`root`):
 * - local: `root` IS the store.
 * - s3: `root` is a cache; `ensureLocal` downloads on demand, `putFile` uploads and keeps a cached copy.
 */
export interface Storage {
  kind: 'local' | 's3';
  root: string;
  /** Local path for a key (validated). The file may not exist yet for S3 — use ensureLocal to read. */
  pathFor(key: string): string;
  /** Makes the object available locally and returns its path. */
  ensureLocal(key: string): Promise<string>;
  /** Moves a finished local file into storage under `key`. */
  putFile(key: string, fromPath: string): Promise<void>;
  exists(key: string): Promise<boolean>;
  /** Streams a small object (thumbnails, JSON) without touching the local cache. */
  read(key: string): Promise<Readable>;
  /** Removes a folder with all in it, or one file. */
  remove(prefix: string): Promise<void>;
  /** Time-limited direct download URL (S3 only). */
  signedUrl?(key: string, o: { contentType: string; downloadName?: string }): Promise<string>;
  /** Time-limited link that stores one object with a PUT (S3 only). */
  uploadUrl?(key: string): Promise<string>;
  /** Origin that signed URLs point at, for the CSP (S3 only). */
  publicOrigin?: string;
}

const KEY = /^[a-z0-9/_.-]+$/;

function keyPath(root: string, key: string): string {
  if (!KEY.test(key) || key.includes('..') || key.startsWith('/')) throw new Error('Invalid storage key');
  const p = path.resolve(root, key);
  if (!p.startsWith(path.resolve(root) + path.sep)) throw new Error('Storage key escapes root');
  return p;
}

async function moveFile(from: string, to: string) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  try {
    await fsp.rename(from, to);
  } catch {
    await fsp.copyFile(from, to); // cross-device
    await fsp.rm(from, { force: true });
  }
}

const isFile = async (p: string) => !!(await fsp.stat(p).catch(() => null))?.isFile();

export function localStorage(root: string): Storage {
  fs.mkdirSync(root, { recursive: true });
  const pathFor = (key: string) => keyPath(root, key);
  return {
    kind: 'local',
    root,
    pathFor,
    async ensureLocal(key) {
      const p = pathFor(key);
      if (!(await isFile(p))) throw new Error(`Missing stored file ${key}`);
      return p;
    },
    putFile: (key, from) => moveFile(from, pathFor(key)),
    exists: (key) => isFile(pathFor(key)),
    read: async (key) => fs.createReadStream(pathFor(key)),
    async remove(prefix) {
      await fsp.rm(pathFor(prefix), { recursive: true, force: true });
    },
  };
}

export interface S3Options {
  bucket: string;
  region: string;
  endpoint?: string;
  forcePathStyle?: boolean;
  accessKeyId?: string;
  secretAccessKey?: string;
  signedUrlTtlSec: number;
  cacheDir: string;
}

export function s3Storage(o: S3Options): Storage {
  fs.mkdirSync(o.cacheDir, { recursive: true });
  const config: S3ClientConfig = {
    region: o.region,
    endpoint: o.endpoint || undefined,
    forcePathStyle: o.forcePathStyle,
    requestHandler: { connectionTimeout: 10_000, socketTimeout: 5 * 60_000 }, // the default waits for ever on a dead connection
    // Plain (non aws-chunked) uploads: compatible with R2, MinIO and other S3-compatible stores.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
    ...(o.accessKeyId && o.secretAccessKey ? { credentials: { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey } } : {}),
  };
  const s3 = new S3Client(config);
  const Bucket = o.bucket;
  const pathFor = (key: string) => keyPath(o.cacheDir, key);
  const inflight = new Map<string, Promise<string>>();
  const publicOrigin = o.endpoint ? new URL(o.endpoint).origin : `https://${o.bucket}.s3.${o.region}.amazonaws.com`;

  const download = async (key: string) => {
    const dest = pathFor(key);
    const part = `${dest}.download-${process.pid}`;
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const res = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
    if (!res.Body) throw new Error(`Empty object ${key}`);
    const { pipeline } = await import('node:stream/promises');
    await pipeline(res.Body as Readable, fs.createWriteStream(part));
    await fsp.rename(part, dest);
    return dest;
  };

  return {
    kind: 's3',
    root: o.cacheDir,
    pathFor,
    publicOrigin,
    async ensureLocal(key) {
      const p = pathFor(key);
      if (await isFile(p)) {
        const now = new Date();
        await fsp.utimes(p, now, now).catch(() => {}); // marks recent use for cache eviction
        return p;
      }
      // One download per key even when several jobs ask at once.
      let job = inflight.get(key);
      if (!job) {
        job = download(key).finally(() => inflight.delete(key));
        inflight.set(key, job);
      }
      return job;
    },
    async putFile(key, from) {
      const size = (await fsp.stat(from)).size;
      // lib-storage switches to multipart above 5 MB parts, so files beyond the 5 GB single-PUT limit work.
      await new Upload({ client: s3, params: { Bucket, Key: key, Body: fs.createReadStream(from), ContentLength: size }, queueSize: 4 }).done();
      await moveFile(from, pathFor(key)); // keep a cached copy for processing
    },
    async exists(key) {
      try {
        await s3.send(new HeadObjectCommand({ Bucket, Key: key }));
        return true;
      } catch (e) {
        const status = (e as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode;
        if (status === 404 || (e as Error).name === 'NotFound') return false;
        throw e;
      }
    },
    async read(key) {
      const res = await s3.send(new GetObjectCommand({ Bucket, Key: key }));
      if (!res.Body) throw new Error(`Empty object ${key}`);
      return res.Body as Readable;
    },
    async remove(prefix) {
      keyPath(o.cacheDir, prefix); // validate
      // The list below finds only what is inside a folder.
      if (path.posix.extname(prefix)) await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: [{ Key: prefix }], Quiet: true } }));
      let token: string | undefined;
      do {
        const list = await s3.send(new ListObjectsV2Command({ Bucket, Prefix: prefix.replace(/\/?$/, '/'), ContinuationToken: token }));
        const keys = (list.Contents ?? []).map((c) => ({ Key: c.Key! }));
        if (keys.length) {
          const { Errors } = await s3.send(new DeleteObjectsCommand({ Bucket, Delete: { Objects: keys, Quiet: true } }));
          if (Errors?.length) throw new Error(`The bucket kept ${Errors.length} of ${keys.length} files (${Errors[0]!.Code})`); // it answers 200 all the same
        }
        token = list.IsTruncated ? list.NextContinuationToken : undefined;
      } while (token);
      await fsp.rm(pathFor(prefix), { recursive: true, force: true });
    },
    signedUrl(key, { contentType, downloadName }) {
      return getSignedUrl(s3, new GetObjectCommand({
        Bucket, Key: key, ResponseContentType: contentType,
        ResponseContentDisposition: downloadName ? `attachment; filename="${downloadName}"` : undefined,
      }), { expiresIn: o.signedUrlTtlSec });
    },
    uploadUrl: (key) => getSignedUrl(s3, new PutObjectCommand({ Bucket, Key: key }), { expiresIn: o.signedUrlTtlSec }),
  };
}

/** S3 mode: drop cached copies not used for `days` (the bucket keeps the originals). */
export async function evictCache(storage: Storage, days: number) {
  if (storage.kind !== 's3') return;
  const cutoff = Date.now() - days * 86400_000;
  const walk = async (dir: string): Promise<void> => {
    for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) await walk(p);
      else if ((await fsp.stat(p)).mtimeMs < cutoff) await fsp.rm(p, { force: true });
    }
  };
  await walk(path.join(storage.root, 'projects'));
}

export function makeStorage(cfg: { storage: 'local' | 's3'; storageDir: string; s3: Omit<S3Options, 'signedUrlTtlSec' | 'cacheDir'>; signedUrlTtlSec: number }): Storage {
  return cfg.storage === 's3' ? s3Storage({ ...cfg.s3, signedUrlTtlSec: cfg.signedUrlTtlSec, cacheDir: cfg.storageDir }) : localStorage(cfg.storageDir);
}

export const assetKey = (projectId: string, assetId: string, file: string) => `projects/${projectId}/assets/${assetId}/${file}`;
export const exportKey = (projectId: string, exportId: string) => `projects/${projectId}/exports/${exportId}.mp4`;
