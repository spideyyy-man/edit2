import http from 'node:http';
import crypto from 'node:crypto';
import type { AddressInfo } from 'node:net';

// Minimal in-memory S3 (path-style) for tests: PUT/GET(Range)/HEAD/DELETE objects, ListObjectsV2,
// DeleteObjects, multipart upload. Signatures are not checked; this tests our adapter, not AWS.

export interface FakeS3 { url: string; objects: Map<string, Buffer>; gets: Map<string, number>; multipartCompleted: number; /** Deletes answer 200 and report AccessDenied, as S3 does for a key without that right. */ denyDeletes: boolean; close(): Promise<void> }

const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function startFakeS3(bucket: string): Promise<FakeS3> {
  const objects = new Map<string, Buffer>();
  const gets = new Map<string, number>();
  const uploads = new Map<string, Map<number, Buffer>>();
  const state = { multipartCompleted: 0, denyDeletes: false };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url!, 'http://x');
    const [, b, ...rest] = u.pathname.split('/');
    const key = decodeURIComponent(rest.join('/'));
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const q = u.searchParams;
    const send = (status: number, payload: string | Buffer = '', headers: Record<string, string | number> = {}) => {
      res.writeHead(status, headers);
      res.end(payload);
    };
    if (b !== bucket) return send(404, '<Error><Code>NoSuchBucket</Code></Error>');
    if (!key) {
      if (req.method === 'GET' && q.get('list-type') === '2') {
        const prefix = q.get('prefix') ?? '';
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        return send(200, `<?xml version="1.0"?><ListBucketResult><Name>${bucket}</Name><Prefix>${xmlEscape(prefix)}</Prefix><KeyCount>${keys.length}</KeyCount><IsTruncated>false</IsTruncated>${
          keys.map((k) => `<Contents><Key>${xmlEscape(k)}</Key><Size>${objects.get(k)!.length}</Size></Contents>`).join('')}</ListBucketResult>`, { 'content-type': 'application/xml' });
      }
      if (req.method === 'POST' && q.has('delete')) {
        const keys = [...body.toString().matchAll(/<Key>([^<]+)<\/Key>/g)].map((m) => m[1]!.replace(/&amp;/g, '&'));
        if (state.denyDeletes) return send(200, `<?xml version="1.0"?><DeleteResult>${keys.map((k) => `<Error><Key>${xmlEscape(k)}</Key><Code>AccessDenied</Code><Message>Denied</Message></Error>`).join('')}</DeleteResult>`, { 'content-type': 'application/xml' });
        for (const k of keys) objects.delete(k);
        return send(200, `<?xml version="1.0"?><DeleteResult>${keys.map((k) => `<Deleted><Key>${xmlEscape(k)}</Key></Deleted>`).join('')}</DeleteResult>`, { 'content-type': 'application/xml' });
      }
      return send(400);
    }
    if (req.method === 'POST' && q.has('uploads')) {
      const id = crypto.randomUUID();
      uploads.set(id, new Map());
      return send(200, `<?xml version="1.0"?><InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${xmlEscape(key)}</Key><UploadId>${id}</UploadId></InitiateMultipartUploadResult>`, { 'content-type': 'application/xml' });
    }
    if (req.method === 'PUT' && q.has('uploadId')) {
      uploads.get(q.get('uploadId')!)!.set(Number(q.get('partNumber')), body);
      return send(200, '', { ETag: `"${crypto.createHash('md5').update(body).digest('hex')}"` });
    }
    if (req.method === 'POST' && q.has('uploadId')) {
      const parts = uploads.get(q.get('uploadId')!)!;
      objects.set(key, Buffer.concat([...parts.entries()].sort((a, c) => a[0] - c[0]).map(([, v]) => v)));
      uploads.delete(q.get('uploadId')!);
      state.multipartCompleted++;
      return send(200, `<?xml version="1.0"?><CompleteMultipartUploadResult><Key>${xmlEscape(key)}</Key><ETag>"x"</ETag></CompleteMultipartUploadResult>`, { 'content-type': 'application/xml' });
    }
    if (req.method === 'DELETE' && q.has('uploadId')) {
      uploads.delete(q.get('uploadId')!);
      return send(204);
    }
    if (req.method === 'PUT') {
      objects.set(key, body);
      return send(200, '', { ETag: '"x"' });
    }
    const obj = objects.get(key);
    if (req.method === 'DELETE') {
      objects.delete(key);
      return send(204);
    }
    if (!obj) return send(404, req.method === 'HEAD' ? '' : '<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>', { 'content-type': 'application/xml' });
    const type = q.get('response-content-type') ?? 'application/octet-stream';
    const disp = q.get('response-content-disposition');
    const headers: Record<string, string | number> = { 'content-type': type, 'accept-ranges': 'bytes', ...(disp ? { 'content-disposition': disp } : {}) };
    if (req.method === 'HEAD') return send(200, '', { ...headers, 'content-length': obj.length });
    gets.set(key, (gets.get(key) ?? 0) + 1);
    const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? '');
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Number(range[2]) : obj.length - 1;
      return send(206, obj.subarray(start, end + 1), { ...headers, 'content-range': `bytes ${start}-${end}/${obj.length}` });
    }
    return send(200, obj, headers);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`, objects, gets,
    get multipartCompleted() { return state.multipartCompleted; },
    get denyDeletes() { return state.denyDeletes; },
    set denyDeletes(v) { state.denyDeletes = v; },
    close: () => new Promise((r) => server.close(() => r())),
  };
}
