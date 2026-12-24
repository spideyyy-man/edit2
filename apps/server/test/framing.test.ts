import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import { emptyTimeline, makeClip, type Timeline } from '@cutroom/shared';
import type { AssetRow } from '../src/http';
import { loadConfig } from '../src/config';
import { classify } from '../src/media/ffmpeg';
import { faceCenter } from '../src/processing';
import { coverFocus, frameFootage, retarget } from '../src/render/framing';
import { buildRenderPlan, type RenderAsset } from '../src/render/plan';

// Footage framing: a landscape talking head cropped around the face for a vertical film, and punch-ins at jump cuts.

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit2-framing-'));
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const asset = (id: string, width: number, height: number) => ({ id, kind: 'video', name: id, metadata: { width, height, duration: 60 } }) as unknown as AssetRow;
/** Segments of one clip on the video track, [sourceIn, duration] in seconds at 30 fps. */
function cut(frameW: number, frameH: number, assetId: string, segs: [number, number][]): Timeline {
  const tl = emptyTimeline(30, frameW, frameH);
  let at = 0;
  const clips = segs.map(([from, len]) => { const c = makeClip({ type: 'media', assetId, start: at, duration: len * 30, sourceIn: from * 30 }); at += len * 30; return c; });
  return { ...tl, tracks: tl.tracks.map((t) => (t.kind === 'video' ? { ...t, clips } : t)) };
}
const videoClips = (tl: Timeline) => tl.tracks.find((t) => t.kind === 'video')!.clips;

describe('phone footage', () => {
  it('reads the rotation from the display matrix, as ffmpeg 5+ reports it, or from the older tag', () => {
    const video = (o: object) => classify({ streams: [{ index: 0, codec_type: 'video', codec_name: 'h264', width: 1920, height: 1080, ...o }], format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '3' } } as unknown as Parameters<typeof classify>[0]);
    expect(video({ side_data_list: [{ side_data_type: 'Display Matrix', rotation: -90 }] }).rotation).toBe(-90);
    expect(video({ tags: { rotate: '90' } }).rotation).toBe(90);
    expect(video({}).rotation).toBeUndefined();
  });
});

describe('footage framing', () => {
  it('finds where to crop so the face sits in the middle, and stops at the picture edge', () => {
    const f = coverFocus({ w: 1920, h: 1080 }, { w: 1080, h: 1920 }, 1, { x: 0.7, y: 0.4 });
    expect(f.x).toBeCloseTo((0.7 * 3413.33 - 540) / (3413.33 - 1080), 3);
    expect(f.y).toBe(0.5); // the height already fits: nowhere to move
    expect(coverFocus({ w: 1920, h: 1080 }, { w: 1080, h: 1920 }, 1, { x: 0.98, y: 0.5 }).x).toBe(1);
    // A punch-in has only the zoom's margin to move in: x moves within it, y is clamped at the top edge.
    const p = coverFocus({ w: 1920, h: 1080 }, { w: 1920, h: 1080 }, 1.15, { x: 0.52, y: 0.4 });
    expect(p.x).toBeCloseTo((0.52 * 2208 - 960) / (2208 - 1920), 3);
    expect(p.y).toBe(0);
  });

  it('punches in at every other jump cut of a clip that fills the frame, never on short segments', () => {
    const clips = new Map([['a', asset('a', 1920, 1080)]]);
    const out = videoClips(frameFootage(cut(1920, 1080, 'a', [[0, 2], [3, 2], [6, 2], [9, 0.5], [10, 2]]), clips, {}));
    expect(out.map((c) => c.transform.scale)).toEqual([1, 1.15, 1, 1, 1]);
    expect(out[0]!.focus).toBeUndefined(); // wide and the same shape as the frame: left as it was
    expect(out[1]!.focus).toEqual(coverFocus({ w: 1920, h: 1080 }, { w: 1920, h: 1080 }, 1.15, { x: 0.5, y: 0.4 }));
    // Back-to-back segments with no cut between them keep their framing.
    expect(videoClips(frameFootage(cut(1920, 1080, 'a', [[0, 2], [2, 2]]), clips, {})).map((c) => c.transform.scale)).toEqual([1, 1]);
  });

  it('crops a landscape clip around the face for a vertical film, and leaves it whole when no face was found', () => {
    const clips = new Map([['a', asset('a', 1920, 1080)]]);
    const tl = cut(1080, 1920, 'a', [[0, 2], [3, 2]]);
    const faced = videoClips(frameFootage(tl, clips, { a: { x: 0.7, y: 0.4 } }));
    expect(faced.map((c) => [c.transform.scale, c.focus?.x !== undefined])).toEqual([[1, true], [1.15, true]]);
    expect(faced[0]!.focus).toEqual(coverFocus({ w: 1920, h: 1080 }, { w: 1080, h: 1920 }, 1, { x: 0.7, y: 0.4 }));
    expect(videoClips(frameFootage(tl, clips, {})).every((c) => !c.focus && c.transform.scale === 1)).toBe(true);
  });

  it('retargets a 16:9 cut to a Reels delivery: same short side, cropped on the face, punch-ins kept', () => {
    const clips = new Map([['a', asset('a', 1920, 1080)]]);
    const wide = frameFootage(cut(1920, 1080, 'a', [[0, 2], [3, 2]]), clips, { a: { x: 0.7, y: 0.4 } });
    const reels = retarget(wide, 9 / 16, clips, { a: { x: 0.7, y: 0.4 } });
    expect([reels.width, reels.height]).toEqual([1080, 1920]);
    expect(videoClips(reels).map((c) => c.transform.scale)).toEqual([1, 1.15]);
    expect(videoClips(reels)[0]!.focus).toEqual(coverFocus({ w: 1920, h: 1080 }, { w: 1080, h: 1920 }, 1, { x: 0.7, y: 0.4 }));
    expect(retarget(wide, 16 / 9, clips, {})).toBe(wide); // same shape: untouched
    expect([retarget(wide, 4 / 5, clips, {}).width, retarget(wide, 4 / 5, clips, {}).height]).toEqual([1080, 1350]);
  });

  it('takes the face where it shows in at least a third of the frames', () => {
    expect(faceCenter([[0.6, 0.4, 0.1, 0.1], null, [0.7, 0.5, 0.1, 0.1], [0.65, 0.45, 0.1, 0.1]])).toEqual({ x: 0.65, y: 0.45 });
    expect(faceCenter([[0.6, 0.4, 0.1, 0.1], null, null, null])).toBeNull();
    expect(faceCenter([])).toBeNull();
  });

  it('renders the crop where the focus says: the right half of a landscape clip fills a vertical frame', () => {
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=red:s=1920x1080:d=1:r=30', '-vf',
      "drawbox=x=960:y=0:w=960:h=1080:color=blue:t=fill", '-pix_fmt', 'yuv420p', 'halves.mp4'], { cwd: dir });
    const tl = cut(270, 480, 'v', [[0, 1]]);
    const clip = { ...videoClips(tl)[0]!, focus: { x: 1, y: 0.5 } };
    const timeline = { ...tl, tracks: tl.tracks.map((t) => (t.kind === 'video' ? { ...t, clips: [clip] } : t)) };
    const assets = new Map<string, RenderAsset>([['v', { id: 'v', path: 'halves.mp4', kind: 'video', hasVideo: true, hasAudio: false, duration: 1 }]]);
    const plan = buildRenderPlan(timeline, assets, { width: 270, height: 480, fps: 30, preset: 'ultrafast', crf: 30, audioKbps: 128, burnCaptions: false, assPath: 'subs.ass', output: 'out.mp4' });
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...plan.inputs, '-filter_complex', plan.filter, ...plan.outputArgs], { cwd: dir });
    // Mean colour of the rendered frame at 0.5 s: blue, with no red from the left half.
    const rgb = spawnSync('ffmpeg', ['-v', 'error', '-ss', '0.5', '-i', 'out.mp4', '-frames:v', '1', '-vf', 'scale=1:1:flags=area', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'], { cwd: dir, encoding: 'buffer' }).stdout;
    expect(rgb[2]!).toBeGreaterThan(150);
    expect(rgb[0]!).toBeLessThan(60);
  }, 60_000);

  const python = loadConfig().whisperPython;
  const hasCv = !!python && spawnSync(python, ['-I', '-c', 'import cv2'], { encoding: 'utf8' }).status === 0;
  it.runIf(hasCv || process.env.CI)('faces.py reads frames and reports no face in an empty picture', () => {
    execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=gray:s=640x360', '-frames:v', '1', 'blank.jpg'], { cwd: dir });
    const r = spawnSync(python, ['-I', path.join(__dirname, '..', 'scripts', 'faces.py'), path.join(dir, 'blank.jpg'), path.join(dir, 'missing.jpg')], { encoding: 'utf8' });
    expect(r.status, r.stderr).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual([null, null]);
  });
});
