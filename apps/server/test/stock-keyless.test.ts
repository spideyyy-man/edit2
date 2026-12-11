import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type Config } from '../src/config';
import { isAllowedLicence, isAllowedStockUrl, providersForKind, stockCapabilities, stockProviders } from '../src/providers/stock';

// Keyless stock (Openverse, Wikimedia Commons, NASA, Internet Archive): searched only when the person
// allows remote media (MEDIA_REMOTE_ENABLED), and only commercially reusable licences survive.
// fetch is stubbed with responses recorded from the live APIs on 2026-12-06; no network here.

const FIX = path.join(__dirname, 'fixtures', 'stock');
const fixture = (f: string) => JSON.parse(fs.readFileSync(path.join(FIX, f), 'utf8'));
const cfg = (o: Partial<Config> = {}) => loadConfig({ env: 'test', databaseUrl: '', dataDir: 'memory://', openaiApiKey: '', ...o });
const remote = cfg({ mediaRemoteEnabled: true });
const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200, headers: { 'content-type': 'application/json' } });

afterEach(() => vi.unstubAllGlobals());

describe('licence filter', () => {
  it('isAllowedLicence keeps CC0, PD and CC BY and drops NC, ND and SA', () => {
    for (const l of ['cc0', 'pdm', 'by', 'CC0 1.0', 'Public domain', 'CC BY 4.0', 'http://creativecommons.org/licenses/by/3.0/',
      'http://creativecommons.org/publicdomain/zero/1.0/', 'NASA media (no copyright)', 'Pexels License', 'Pixabay Content License'])
      expect(isAllowedLicence(l), l).toBe(true);
    for (const l of ['by-nc', 'by-sa', 'by-nd', 'CC BY-SA 4.0', 'CC BY-NC 2.0', 'http://creativecommons.org/licenses/by-nc-sa/3.0/',
      'All rights reserved', '', 'Copyrighted free use? unknown'])
      expect(isAllowedLicence(l), l).toBe(false);
  });
});

describe('keyless providers', () => {
  it('are offered only when remote media is allowed', () => {
    expect(stockProviders(cfg()).map((p) => p.name)).toEqual([]);
    expect(stockProviders(remote).map((p) => p.name)).toEqual(['openverse', 'wikimedia', 'nasa', 'archive']);
    expect(providersForKind(remote, 'sfx').map((p) => p.name)).toEqual(['openverse']);
    expect(stockCapabilities(remote).find((c) => c.kind === 'video')!.available).toBe(true);
  });

  it('each keyless provider maps its API response to candidates with licence, author and sourceUrl', async () => {
    const wiki = fixture('wikimedia.json');
    const first = Object.values<any>(wiki.query.pages)[0];
    first.imageinfo[0].extmetadata.LicenseShortName.value = 'CC BY 4.0'; // the recording has only CC BY-SA files
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (u: string) => {
      urls.push(u);
      if (u.includes('api.openverse.org/v1/images')) return json(fixture('openverse-image.json'));
      if (u.includes('api.openverse.org/v1/audio')) return json(fixture('openverse-audio.json'));
      if (u.includes('commons.wikimedia.org')) return json(wiki);
      if (u.includes('images-api.nasa.gov') && u.includes('media_type=video')) return json(fixture('nasa-video.json'));
      if (u.includes('images-api.nasa.gov')) return json(fixture('nasa-image.json'));
      if (u.includes('images-assets.nasa.gov') && u.endsWith('collection.json')) return json(fixture('nasa-manifest.json'));
      if (u.includes('archive.org/advancedsearch')) return json(fixture('archive-search.json'));
      if (u.includes('archive.org/metadata/ocean-wave')) return json(fixture('archive-metadata.json'));
      return new Response('not found', { status: 404 });
    }));
    const by = (n: string) => stockProviders(remote).find((p) => p.name === n)!;
    const sig = new AbortController().signal;
    const all = [
      ...(await by('openverse').search('ocean waves', 'image', sig, 4)),
      ...(await by('openverse').search('whoosh', 'sfx', sig, 4)),
      ...(await by('wikimedia').search('ocean waves', 'image', sig, 4)),
      ...(await by('nasa').search('ocean waves', 'image', sig, 4)),
      ...(await by('nasa').search('ocean waves', 'video', sig, 4)),
      ...(await by('archive').search('ocean waves', 'video', sig, 4)),
    ];
    const per = (n: string) => all.filter((c) => c.provider === n);
    expect(per('openverse').length).toBe(4);
    expect(per('wikimedia').length).toBe(1); // the BY-SA files are dropped
    expect(per('nasa').some((c) => c.kind === 'video' && c.downloadUrl.startsWith('https://images-assets.nasa.gov/') && c.downloadUrl.endsWith('.mp4'))).toBe(true);
    expect(per('archive').map((c) => c.sourceUrl)).toEqual(['https://archive.org/details/ocean-wave']); // the NC item is dropped
    for (const c of all) {
      expect(isAllowedLicence(c.license), `${c.provider}: ${c.license}`).toBe(true);
      expect(c.sourceUrl, c.provider).toMatch(/^https:\/\//);
      expect(c.author ?? '', c.provider).not.toBe(undefined);
      expect(isAllowedStockUrl(remote, c.downloadUrl), `${c.provider}: ${c.downloadUrl}`).toBe(true);
    }
    expect(per('openverse').find((c) => c.kind === 'sfx')!.durationSec).toBeGreaterThan(0);
    expect(urls.every((u) => u.startsWith('https://'))).toBe(true);
  });

  it('downloads are only allowed from the provider hosts', () => {
    for (const u of ['https://upload.wikimedia.org/a.jpg', 'https://images-assets.nasa.gov/video/x/x~mobile.mp4', 'https://ia800309.us.archive.org/1/items/x/a.mp4',
      'https://archive.org/download/x/a.mp4', 'https://cdn.freesound.org/previews/1/1-hq.mp3', 'https://live.staticflickr.com/1/2_b.jpg'])
      expect(isAllowedStockUrl(remote, u), u).toBe(true);
    for (const u of ['https://evil.example/a.mp4', 'http://images-assets.nasa.gov/a.mp4', 'https://archive.org.evil.example/a.mp4'])
      expect(isAllowedStockUrl(remote, u), u).toBe(false);
    expect(isAllowedStockUrl(cfg(), 'https://upload.wikimedia.org/a.jpg')).toBe(false); // remote media off
  });
});
