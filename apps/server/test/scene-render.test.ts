import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../src/config';
import { validateSceneCode, buildSceneHtml } from '../src/ai/sceneCode';
import { resolveVisualEngine, sceneRenderStatus, renderSceneToVideo } from '../src/providers/sceneRender';
import { titleGraphicPlacement } from '../src/ai/production/compose';

const cfg = (o: Partial<Config> = {}) => loadConfig({ env: 'test', databaseUrl: '', dataDir: 'memory://', ...o });

const VALID = `window.__createScene = function (THREE, stage, W, H) {
  var r = new THREE.WebGLRenderer(); r.setSize(W, H); stage.appendChild(r.domElement);
  var s = new THREE.Scene(), c = new THREE.PerspectiveCamera(50, W/H, 0.1, 100);
  var box = new THREE.Mesh(new THREE.BoxGeometry(1,1,1), new THREE.MeshBasicMaterial({color:0x44aaff}));
  s.add(box); c.position.z = 3;
  return { seek: function (t) { box.rotation.y = t; r.render(s, c); } };
};`;

describe('validateSceneCode (Claude-authored scene code is sanitised)', () => {
  it('accepts a well-formed scene', () => {
    const v = validateSceneCode(VALID);
    expect(v.ok).toBe(true);
    expect(v.code).toContain('__createScene');
  });
  it('strips a markdown fence', () => {
    const v = validateSceneCode('```js\n' + VALID + '\n```');
    expect(v.ok).toBe(true);
    expect(v.code).not.toContain('```');
  });
  it('rejects code missing the contract', () => {
    expect(validateSceneCode('const x = 1;').ok).toBe(false);
    expect(validateSceneCode('window.__createScene = function(){ return {}; }').reason).toMatch(/seek/);
  });
  it('rejects network / escape attempts', () => {
    expect(validateSceneCode(VALID.replace('r.render(s, c);', 'fetch("https://x.y/z"); r.render(s,c);')).ok).toBe(false);
    expect(validateSceneCode(VALID + '\nimport("x");').ok).toBe(false);
    expect(validateSceneCode(VALID.replace('0x44aaff', '0x44aaff; var u="http://evil.test/a"')).ok).toBe(false);
    expect(validateSceneCode(VALID + '\neval("1");').ok).toBe(false);
  });
});

describe('buildSceneHtml (self-contained, offline)', () => {
  it('embeds Three.js, the scene code and the deterministic seek harness', async () => {
    const html = await buildSceneHtml(VALID, { width: 640, height: 360, caption: 'Hello <there>', kicker: 'Scene' });
    expect(html).toContain('__createScene');
    expect(html).toContain('window.seek');
    expect(html).toContain('THREE'); // bundled library present
    expect(html).not.toMatch(/src\s*=\s*["']https?:/); // no external resource
    expect(html).toContain('Hello &lt;there&gt;'); // caption HTML-escaped
  });
});

describe('resolveVisualEngine', () => {
  it('auto uses render only when Claude + a browser are available', () => {
    expect(resolveVisualEngine(cfg(), { claudeAvailable: true, browserAvailable: true })).toBe('render');
    expect(resolveVisualEngine(cfg(), { claudeAvailable: false, browserAvailable: true })).toBe('image');
    expect(resolveVisualEngine(cfg(), { claudeAvailable: true, browserAvailable: false })).toBe('image');
  });
  it('honours the explicit override', () => {
    expect(resolveVisualEngine(cfg({ visualEngine: 'image' }), { claudeAvailable: true, browserAvailable: true })).toBe('image');
    expect(resolveVisualEngine(cfg({ visualEngine: 'render' }), { claudeAvailable: false, browserAvailable: false })).toBe('render');
  });
});

describe('titleGraphicPlacement (no caption/title overlap)', () => {
  it('scene 0 is a centred title', () => {
    expect(titleGraphicPlacement(0, true)).toEqual({ template: 'title' });
  });
  it('later scenes raise the lower-third above bottom captions', () => {
    const p = titleGraphicPlacement(2, true);
    expect(p.template).toBe('lowerThird');
    expect(p.style?.y).toBeLessThan(0.5); // moved to the upper third
  });
  it('without bottom captions the lower-third keeps its default position', () => {
    expect(titleGraphicPlacement(2, false)).toEqual({ template: 'lowerThird' });
  });
});

// Opt-in: actually render a scene to MP4, offline. Skips when no Chromium is installed (e.g. CI without
// `npx playwright install chromium`). Proves the integrated render→encode pipeline end to end.
describe('renderSceneToVideo (real offline render)', () => {
  it('renders a deterministic scene to a valid MP4 with no network', async (c) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'edit2-scene-'));
    const rcfg = cfg({ tmpDir: tmp });
    const status = await sceneRenderStatus(rcfg);
    if (!status.available) return c.skip();
    const html = await buildSceneHtml(VALID, { width: 320, height: 180 });
    const out = path.join(tmp, 'out.mp4');
    const res = await renderSceneToVideo({
      html, width: 320, height: 180, fps: 10, durationSec: 1, outPath: out,
      cfg: rcfg, signal: AbortSignal.timeout(120_000),
    });
    expect(res.frames).toBe(10);
    expect(fs.existsSync(out)).toBe(true);
    expect(fs.statSync(out).size).toBeGreaterThan(1000);
    fs.rmSync(tmp, { recursive: true, force: true });
  }, 120_000);
});
