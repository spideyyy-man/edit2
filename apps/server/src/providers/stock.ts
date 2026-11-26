import fsp from 'node:fs/promises';
import path from 'node:path';
import type { Config } from '../config';

/**
 * Stock-media sourcing: genuine search + retrieval of licensed images, video clips and music from
 * free providers, keyed by the user's own API credentials. This is distinct from image *generation*.
 *
 *   - Pexels  (images + video) — operational with PEXELS_API_KEY (free).  Pexels License.
 *   - Jamendo (music)          — operational with JAMENDO_CLIENT_ID (free). Creative Commons.
 *
 * Nothing here is faked: with no key the capability reports `unavailable` and no results are returned.
 * Downloads are SSRF-guarded (https only, host-allowlisted to the configured providers, size-capped)
 * and the stored asset records its provider, source URL, author and licence.
 */

export type StockKind = 'image' | 'video' | 'music';

export interface StockCandidate {
  provider: string;
  kind: StockKind;
  /** Remote thumbnail/poster URL (proxied for preview; never exposed raw to the client). */
  thumbUrl: string;
  /** Remote URL used for in-browser preview playback (image/video/audio); null when none exists. */
  previewUrl: string | null;
  /** The media file to fetch when selected. */
  downloadUrl: string;
  width?: number;
  height?: number;
  durationSec?: number;
  title?: string;
  author?: string;
  authorUrl?: string;
  /** The provider page for the asset (attribution). */
  sourceUrl: string;
  license: string;
}

export interface StockProvider {
  name: string;
  kinds: StockKind[];
  /** Host suffixes this provider's files may be downloaded from (SSRF allowlist). */
  hosts: string[];
  search(query: string, kind: StockKind, signal: AbortSignal, limit: number): Promise<StockCandidate[]>;
}

function pexelsProvider(cfg: Config): StockProvider {
  const headers = { Authorization: cfg.pexelsApiKey };
  const LICENSE = 'Pexels License — free to use, attribution appreciated';
  return {
    name: 'pexels',
    kinds: ['image', 'video'],
    hosts: ['pexels.com', 'vimeo.com', 'vimeocdn.com'],
    async search(query, kind, signal, limit) {
      const per = Math.min(Math.max(limit, 1), 24);
      const ac = AbortSignal.any([signal, AbortSignal.timeout(20_000)]);
      if (kind === 'image') {
        const res = await fetch(`https://api.pexels.com/v1/search?query=${encodeURIComponent(query)}&per_page=${per}`, { headers, signal: ac });
        if (!res.ok) throw new Error(`Pexels images HTTP ${res.status}`);
        const j = (await res.json()) as { photos?: any[] };
        return (j.photos ?? []).map((p) => {
          const thumb = p.src?.medium ?? p.src?.small ?? p.src?.tiny;
          return {
            provider: 'pexels', kind: 'image' as const,
            thumbUrl: thumb, previewUrl: p.src?.large ?? thumb, downloadUrl: p.src?.large2x ?? p.src?.large ?? p.src?.original,
            width: p.width, height: p.height, title: p.alt || undefined, author: p.photographer, authorUrl: p.photographer_url,
            sourceUrl: p.url, license: LICENSE,
          };
        }).filter((c) => c.downloadUrl && c.thumbUrl);
      }
      const res = await fetch(`https://api.pexels.com/videos/search?query=${encodeURIComponent(query)}&per_page=${per}`, { headers, signal: ac });
      if (!res.ok) throw new Error(`Pexels videos HTTP ${res.status}`);
      const j = (await res.json()) as { videos?: any[] };
      return (j.videos ?? []).map((v) => {
        // Prefer an mp4 up to 1080p, largest first.
        const files = (v.video_files ?? []).filter((f: any) => (f.file_type ?? '').includes('mp4') && (f.height ?? 0) <= 1080).sort((a: any, b: any) => (b.height ?? 0) - (a.height ?? 0));
        const file = files[0] ?? (v.video_files ?? [])[0];
        return {
          provider: 'pexels', kind: 'video' as const, thumbUrl: v.image, previewUrl: file?.link ?? null, downloadUrl: file?.link,
          width: file?.width ?? v.width, height: file?.height ?? v.height, durationSec: v.duration,
          author: v.user?.name, authorUrl: v.user?.url, sourceUrl: v.url, license: LICENSE,
        };
      }).filter((c) => c.downloadUrl && c.thumbUrl);
    },
  };
}

function jamendoProvider(cfg: Config): StockProvider {
  return {
    name: 'jamendo',
    kinds: ['music'],
    hosts: ['jamendo.com'],
    async search(query, _kind, signal, limit) {
      const per = Math.min(Math.max(limit, 1), 24);
      const url = `https://api.jamendo.com/v3.0/tracks/?client_id=${encodeURIComponent(cfg.jamendoClientId)}&format=json&limit=${per}`
        + `&search=${encodeURIComponent(query)}&audiodlformat=mp32&include=musicinfo`;
      const res = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]) });
      if (!res.ok) throw new Error(`Jamendo HTTP ${res.status}`);
      const j = (await res.json()) as { results?: any[] };
      return (j.results ?? []).filter((t) => t.audiodownload_allowed && t.audiodownload).map((t) => ({
        provider: 'jamendo', kind: 'music' as const, thumbUrl: t.image || t.album_image || '', previewUrl: t.audio || t.audiodownload || null, downloadUrl: t.audiodownload,
        durationSec: Number(t.duration) || undefined, title: t.name, author: t.artist_name, authorUrl: t.artist_idstr ? `https://www.jamendo.com/artist/${t.artist_idstr}` : undefined,
        sourceUrl: t.shareurl, license: t.license_ccurl ? `Creative Commons (${String(t.license_ccurl).replace(/^https?:\/\//, '')})` : 'Creative Commons',
      })).filter((c) => c.downloadUrl);
    },
  };
}

/** The configured stock providers (those with credentials). */
export function stockProviders(cfg: Config): StockProvider[] {
  const out: StockProvider[] = [];
  if (cfg.pexelsApiKey) out.push(pexelsProvider(cfg));
  if (cfg.jamendoClientId) out.push(jamendoProvider(cfg));
  return out;
}

export function providersForKind(cfg: Config, kind: StockKind): StockProvider[] {
  return stockProviders(cfg).filter((p) => p.kinds.includes(kind));
}

/** True for IP-literal hosts that must never be fetched (loopback, private, link-local, metadata, etc.). */
export function isPrivateHost(host: string): boolean {
  let h = host.toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1); // IPv6 literal
  // IPv4 literal
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    if ([a, Number(m[3]), Number(m[4])].concat(b).some((n) => n > 255)) return true;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 169 && b === 254) return true;            // link-local (cloud metadata 169.254.169.254)
    if (a === 172 && b >= 16 && b <= 31) return true;   // 172.16/12
    if (a === 192 && b === 168) return true;            // 192.168/16
    if (a === 100 && b >= 64 && b <= 127) return true;  // CGNAT 100.64/10
    if (a >= 224) return true;                          // multicast/reserved
    return false;
  }
  // IPv6 literal
  if (h.includes(':')) {
    if (h === '::1' || h === '::') return true;
    if (h.startsWith('fe80') || h.startsWith('fc') || h.startsWith('fd')) return true; // link-local / ULA
    if (h.startsWith('::ffff:')) return isPrivateHost(h.slice(7)); // IPv4-mapped
    return true; // unknown IPv6 literal: reject to be safe
  }
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.internal') || h.endsWith('.local')) return true;
  return false;
}

/** Validates a URL against the configured providers' host allowlist + protocol + private-IP block. */
export function isAllowedStockUrl(cfg: Config, url: string): boolean {
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username || u.password) return false;
  const host = u.hostname.toLowerCase();
  if (isPrivateHost(host)) return false;
  const hosts = stockProviders(cfg).flatMap((p) => p.hosts);
  return hosts.some((h) => host === h || host.endsWith(`.${h}`));
}

const CAP_BYTES = 200 * 1024 * 1024;
const MAX_REDIRECTS = 5;

/**
 * Fetches a stock URL while validating EVERY hop (not just the first): manual redirect following with
 * each Location re-checked against the provider allowlist, private-IP block and https. Prevents a
 * redirect from bouncing the request to localhost, a private range or an unlisted host.
 */
export async function safeStockFetch(cfg: Config, url: string, signal?: AbortSignal): Promise<Response> {
  let current = url;
  const timeout = AbortSignal.timeout(180_000);
  const sig = signal ? AbortSignal.any([signal, timeout]) : timeout;
  for (let i = 0; i <= MAX_REDIRECTS; i++) {
    if (!isAllowedStockUrl(cfg, current)) throw new Error('URL is not an allowed stock-provider location');
    const res = await fetch(current, { redirect: 'manual', signal: sig });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new Error(`Redirect without a Location (HTTP ${res.status})`);
      current = new URL(loc, current).toString(); // validated at the top of the next iteration
      continue;
    }
    if (!res.ok) throw new Error(`Stock request failed: HTTP ${res.status}`);
    return res;
  }
  throw new Error('Too many redirects');
}

const MEDIA_CT = /^(image|video|audio|application\/octet-stream)/i;

/** Safely downloads a selected stock file to `destDir`; returns the temp path. Throws on any violation. */
export async function downloadStock(cfg: Config, url: string, destDir: string, signal?: AbortSignal): Promise<string> {
  const res = await safeStockFetch(cfg, url, signal);
  const ct = res.headers.get('content-type') ?? '';
  if (ct && !MEDIA_CT.test(ct)) throw new Error(`Refusing non-media content-type "${ct.slice(0, 60)}"`);
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > CAP_BYTES) throw new Error('Stock file exceeds the size limit');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > CAP_BYTES || buf.length < 64) throw new Error('Stock file is empty or too large');
  await fsp.mkdir(destDir, { recursive: true });
  const out = path.join(destDir, 'download.bin'); // extension is derived from content by the ingest probe
  await fsp.writeFile(out, buf);
  return out;
}

export interface StockCapability {
  kind: StockKind;
  available: boolean;
  providers: string[];
  reason: string;
}

export function stockCapabilities(cfg: Config): StockCapability[] {
  const describe = (kind: StockKind, envHint: string): StockCapability => {
    const ps = providersForKind(cfg, kind).map((p) => p.name);
    return {
      kind, available: ps.length > 0, providers: ps,
      reason: ps.length ? `Search & retrieval via ${ps.join(', ')} (remote; downloads are licence-tracked).` : `No provider configured — set ${envHint}, or upload your own.`,
    };
  };
  return [describe('image', 'PEXELS_API_KEY'), describe('video', 'PEXELS_API_KEY'), describe('music', 'JAMENDO_CLIENT_ID')];
}
