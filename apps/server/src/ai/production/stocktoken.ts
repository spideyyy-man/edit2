import crypto from 'node:crypto';
import type { StockKind } from '../../providers/stock';

/**
 * A stock selection reference. The server signs one of these for every real provider search result
 * and returns it to the client. `select` and `preview` accept ONLY a signed ref — never raw URLs,
 * licence or author from the client — so the server can only ever download and store data that it
 * itself produced from a genuine provider response. Tampered or expired refs are rejected.
 */
export interface StockRef {
  provider: string;
  kind: StockKind;
  downloadUrl: string;
  previewUrl: string | null;
  thumbUrl: string | null;
  title?: string;
  author?: string;
  authorUrl?: string;
  sourceUrl?: string;
  license: string;
  width?: number;
  height?: number;
  durationSec?: number;
  /** Expiry (epoch ms). */
  exp: number;
}

const b64u = (b: Buffer) => b.toString('base64url');
const unb64u = (s: string) => Buffer.from(s, 'base64url');

/** Derives a dedicated HMAC key from the app settings key so signing is separate from encryption. */
export function stockSignKey(settingsKey: Buffer): Buffer {
  return crypto.createHmac('sha256', settingsKey).update('edit2:stock-ref:v1').digest();
}

export function signStockRef(key: Buffer, data: Omit<StockRef, 'exp'>, ttlMs = 30 * 60_000): string {
  const payload: StockRef = { ...data, exp: Date.now() + ttlMs };
  const body = b64u(Buffer.from(JSON.stringify(payload), 'utf8'));
  const mac = b64u(crypto.createHmac('sha256', key).update(body).digest());
  return `${body}.${mac}`;
}

/** Returns the trusted payload, or null if the token is malformed, tampered, or expired. */
export function verifyStockRef(key: Buffer, token: string): StockRef | null {
  if (typeof token !== 'string' || token.length > 8192) return null;
  const dot = token.indexOf('.');
  if (dot <= 0) return null;
  const body = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  let expected: Buffer;
  try { expected = crypto.createHmac('sha256', key).update(body).digest(); } catch { return null; }
  let given: Buffer;
  try { given = unb64u(mac); } catch { return null; }
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  let ref: StockRef;
  try { ref = JSON.parse(unb64u(body).toString('utf8')) as StockRef; } catch { return null; }
  if (!ref || typeof ref.exp !== 'number' || ref.exp < Date.now()) return null;
  if (typeof ref.downloadUrl !== 'string' || typeof ref.license !== 'string') return null;
  return ref;
}
