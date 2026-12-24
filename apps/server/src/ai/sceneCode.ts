import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ClaudeController } from '../claude/controller';

/**
 * Claude-authored scene code for the local, keyless visual renderer.
 *
 * Claude is a reasoning/writing layer — it cannot draw pixels. But it CAN author a self-contained
 * animated Three.js scene from the storyboard, which we then render to video locally with the
 * bundled Chromium (see providers/sceneRender.ts). No image/video model and no API key are needed,
 * and nothing leaves the machine: the render runs with the network disabled.
 *
 * Contract: Claude returns a single JS statement that assigns
 *     window.__createScene = function (THREE, stage, W, H) { ...; return { seek: function (t) { ... } } }
 * where `seek(t)` sets the scene state purely from time `t` (seconds) and calls renderer.render once,
 * so every frame is deterministic and reproducible. The harness (buildSceneHtml) supplies THREE, the
 * stage element and the frame size, and draws the caption overlay itself.
 */

const THREE_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../assets/three.min.js');
let threeSourceCache: string | null = null;
async function threeSource(): Promise<string> {
  if (threeSourceCache == null) threeSourceCache = await fsp.readFile(THREE_PATH, 'utf8');
  return threeSourceCache;
}

/** Patterns that must never appear in Claude-authored scene code (network / sandbox escape). */
const FORBIDDEN: { re: RegExp; why: string }[] = [
  { re: /\bimport\b|\brequire\s*\(|importScripts/, why: 'module loading' },
  { re: /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|navigator\.sendBeacon/, why: 'network access' },
  { re: /https?:\/\/|\/\/[a-z0-9.-]+\.[a-z]{2,}/i, why: 'external URL' },
  { re: /<\s*script|document\.write|innerHTML\s*=|insertAdjacentHTML/i, why: 'HTML injection' },
  { re: /\beval\s*\(|new\s+Function\s*\(|setTimeout\s*\(\s*['"`]|setInterval\s*\(\s*['"`]/, why: 'dynamic code evaluation' },
  { re: /localStorage|indexedDB|cookie|crypto\.subtle/i, why: 'storage/credential access' },
];

export interface SceneCodeResult {
  ok: boolean;
  /** Validated scene code (the `window.__createScene = ...` assignment), when ok. */
  code: string | null;
  reason: string;
  model: string | null;
  costUsd: number | null;
}

function stripFences(text: string): string {
  const fenced = /```(?:js|javascript)?\s*([\s\S]*?)```/i.exec(text);
  return (fenced ? fenced[1]! : text).trim();
}

/** Validates Claude's scene code against the contract and the forbidden-pattern list. */
export function validateSceneCode(raw: string): { ok: boolean; code?: string; reason: string } {
  const code = stripFences(raw);
  if (!code) return { ok: false, reason: 'empty scene code' };
  if (code.length > 24_000) return { ok: false, reason: 'scene code too large' };
  if (!/window\.__createScene\s*=/.test(code)) return { ok: false, reason: 'missing window.__createScene assignment' };
  if (!/\bseek\b/.test(code)) return { ok: false, reason: 'missing seek(t) function' };
  for (const f of FORBIDDEN) if (f.re.test(code)) return { ok: false, reason: `forbidden ${f.why}` };
  return { ok: true, code, reason: 'ok' };
}

export interface SceneBlueprint {
  index: number;
  imagePrompt?: string;
  visual?: string;
  mood?: string;
  purpose?: string;
  transition?: string;
  /** What the person asked to change, as a sentence for the prompt. */
  request?: string;
}

/** Asks local Claude to author one animated Three.js scene from the storyboard blueprint. */
export async function authorSceneCode(
  ctl: ClaudeController | null, scene: SceneBlueprint, tone: string, width: number, height: number, signal?: AbortSignal,
): Promise<SceneCodeResult> {
  if (!ctl) return { ok: false, code: null, reason: 'Local Claude Code is not available.', model: null, costUsd: null };
  const subject = (scene.imagePrompt || scene.visual || 'an abstract energy field').slice(0, 600);
  const prompt = [
    'You are a motion-graphics engineer. Write the code for ONE animated 3D scene using Three.js r160.',
    'The scene is a shot in a short video. It must look polished, modern and cinematic — depth, motion, lighting.',
    '',
    `Frame: ${width}x${height}. Subject: ${subject}`,
    tone ? `Overall tone/style: ${tone}.` : '',
    scene.mood ? `Mood: ${scene.mood}.` : '',
    scene.request ?? '',
    '',
    'Output ONLY JavaScript (no prose, no markdown fence, no HTML) that assigns exactly this global:',
    '',
    '  window.__createScene = function (THREE, stage, W, H) {',
    '    // Build a THREE.WebGLRenderer sized W x H and append renderer.domElement to `stage`.',
    '    // Build the scene, camera, lights, meshes/particles for the subject above.',
    '    return {',
    '      seek: function (t) {',
    '        // Set ALL animation purely from t (seconds): rotations, camera, pulses, opacity.',
    '        // Then call renderer.render(scene, camera) exactly once. No requestAnimationFrame.',
    '      }',
    '    };',
    '  };',
    '',
    'Hard rules:',
    '- Use ONLY the THREE argument. Do NOT import, fetch, or reference any URL, font, image or external asset.',
    '- Everything procedural (geometry, colors, CanvasTexture you draw yourself). No network. No DOM beyond `stage`.',
    '- Deterministic: the same t must always produce the same frame. Drive everything from t.',
    '- Keep it robust: wrap nothing in try/catch that hides errors; assume WebGL is available.',
    '- Aim for ~6 seconds of interesting motion (camera move + continuous animation).',
  ].filter(Boolean).join('\n');

  const result = await ctl.run(prompt, { timeoutMs: 180_000, signal });
  if (!result.ok || !result.text) {
    return { ok: false, code: null, reason: result.error || 'Claude returned no scene code.', model: result.model, costUsd: result.costUsd };
  }
  const v = validateSceneCode(result.text);
  if (!v.ok) return { ok: false, code: null, reason: `scene code rejected: ${v.reason}`, model: result.model, costUsd: result.costUsd };
  return { ok: true, code: v.code!, reason: 'ok', model: result.model, costUsd: result.costUsd };
}

/**
 * Wraps validated scene code in a self-contained HTML document: bundled Three.js (offline), a stage
 * element, the caption overlay, and the deterministic seek harness. Returned HTML references no
 * external resource, so it renders with the network disabled.
 */
export async function buildSceneHtml(
  sceneCode: string, opts: { width: number; height: number; caption?: string; kicker?: string },
): Promise<string> {
  const three = await threeSource();
  const esc = (s: string) => (s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]!));
  const cap = esc(opts.caption ?? ''); const kick = esc(opts.kicker ?? '');
  return `<!doctype html><html><head><meta charset="utf-8"/><style>
  html,body{margin:0;padding:0;background:#05070f;overflow:hidden;width:${opts.width}px;height:${opts.height}px}
  #stage{position:fixed;inset:0}
  #cap{position:fixed;left:6%;right:6%;bottom:8%;text-align:center;font-family:"Segoe UI",system-ui,Arial,sans-serif;
    color:#eaf2ff;font-weight:700;font-size:${Math.round(opts.height*0.042)}px;letter-spacing:.3px;
    text-shadow:0 2px 18px rgba(0,0,0,.85),0 0 40px rgba(60,140,255,.3);opacity:0}
  #cap .k{display:block;font-size:${Math.round(opts.height*0.019)}px;font-weight:600;letter-spacing:4px;
    color:#6fd2ff;text-transform:uppercase;margin-bottom:10px;opacity:.9}
  </style></head><body>
  <div id="stage"></div>
  <div id="cap">${kick ? `<span class="k">${kick}</span>` : ''}<span>${cap}</span></div>
  <script>${three}</script>
  <script>${sceneCode}</script>
  <script>
  (function(){
    var W=${opts.width}, H=${opts.height}, scene=null, failed=null, ready=false;
    try { scene = window.__createScene(THREE, document.getElementById('stage'), W, H); ready = !!(scene && scene.seek); }
    catch(e){ failed = String(e && e.message || e); }
    function easeIn(t,a,b){ return t<=a?0 : t>=b?1 : (t-a)/(b-a); }
    window.__status = function(){ return { ready: ready, failed: failed }; };
    window.seek = function(t){
      if(!ready) return false;
      try { scene.seek(t); } catch(e){ failed = String(e && e.message || e); ready=false; return false; }
      document.getElementById('cap').style.opacity = String(easeIn(t, 0.5, 1.3));
      return true;
    };
    if(ready) window.seek(0);
  })();
  </script></body></html>`;
}
