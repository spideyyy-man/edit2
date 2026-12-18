import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { TimelineSchema, makeClip, type Timeline } from '@cutroom/shared';
import { buildRenderPlan, type RenderAsset } from '../src/render/plan';

// Phase 10 (Sound design): prove that `duck` actually lowers the music bus under dialogue in a real
// render, not just that the sidechaincompress filter string is present. We render two 8 s timelines —
// one with duck on, one off — where the music is a constant 200 Hz sine and the "dialogue" is a 3 kHz
// tone that sounds ONLY during 3–5 s. Band-isolating 200 Hz in the output lets us measure the music
// level alone (dialogue is filtered out), so we can compare it with and without ducking, inside and
// outside the dialogue window. The renderer is the pure buildRenderPlan, invoked through ffmpeg exactly
// as the server does (black video base + mixed audio).

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cutroom-duck-'));
const FPS = 30;
const DUR_S = 8;
const F = (s: number) => Math.round(s * FPS);

const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { cwd: dir });

beforeAll(() => {
  // Constant music bed.
  ff('-f', 'lavfi', '-i', `aevalsrc=exprs='0.25*sin(2*PI*200*t)':s=48000:d=${DUR_S}`, 'music.wav');
  // Dialogue: 3 kHz tone gated to 3–5 s (silence elsewhere), well above the 0.03 sidechain threshold.
  ff('-f', 'lavfi', '-i', `aevalsrc=exprs='0.5*sin(2*PI*3000*t)*between(t\\,3\\,5)':s=48000:d=${DUR_S}`, 'dialogue.wav');
});
afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

const assets = new Map<string, RenderAsset>([
  ['mus', { id: 'mus', path: 'music.wav', kind: 'audio', hasVideo: false, hasAudio: true, duration: DUR_S }],
  ['dlg', { id: 'dlg', path: 'dialogue.wav', kind: 'audio', hasVideo: false, hasAudio: true, duration: DUR_S }],
]);

function timeline(duck: boolean): Timeline {
  return TimelineSchema.parse({
    fps: FPS, width: 320, height: 180,
    tracks: [
      { id: 'a1', kind: 'dialogue', name: 'Dialogue', clips: [makeClip({ type: 'media', assetId: 'dlg', start: 0, duration: F(DUR_S) })] },
      { id: 'a2', kind: 'music', name: 'Music', duck, volume: 1, clips: [makeClip({ type: 'media', assetId: 'mus', start: 0, duration: F(DUR_S) })] },
    ],
  });
}

function render(duck: boolean, out: string): void {
  const plan = buildRenderPlan(timeline(duck), assets, {
    width: 320, height: 180, fps: FPS, preset: 'ultrafast', crf: 30,
    audioKbps: 192, burnCaptions: false, assPath: 'subs.ass', output: out,
  });
  // Mirror render.ts (black video base + mixed audio); pass the graph inline.
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...plan.inputs, '-filter_complex', plan.filter, ...plan.outputArgs], { cwd: dir });
}

/** Mean level (dBFS) of the 200 Hz music band in [from,to] of a rendered file, with dialogue filtered out. */
function musicDb(file: string, from: number, to: number): number {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-ss', String(from), '-t', String(to - from), '-i', file,
    '-af', 'bandpass=f=200:width_type=h:width=140,volumedetect', '-f', 'null', '-'], { cwd: dir, encoding: 'utf8' });
  const m = /mean_volume:\s*(-?[\d.]+) dB/.exec(r.stderr);
  if (!m) throw new Error(`volumedetect produced no reading for ${file} ${from}-${to}:\n${r.stderr}`);
  return Number(m[1]);
}

describe('sound design: music ducking', () => {
  it('lowers the music bus under dialogue in a real render, and only where dialogue is present', () => {
    render(false, 'flat.mp4');
    render(true, 'duck.mp4');

    // Windows chosen to clear the compressor's 20 ms attack / 400 ms release transients.
    const clean: [number, number] = [0.3, 2.5]; // no dialogue
    const dlg: [number, number] = [3.6, 4.8]; // dialogue present

    const flatClean = musicDb('flat.mp4', ...clean);
    const flatDlg = musicDb('flat.mp4', ...dlg);
    const duckClean = musicDb('duck.mp4', ...clean);
    const duckDlg = musicDb('duck.mp4', ...dlg);

    // Control: the music is a constant sine, so without ducking the dialogue window is no quieter.
    expect(Math.abs(flatDlg - flatClean)).toBeLessThan(2);
    // Ducking must not attenuate the music where there is no dialogue.
    expect(Math.abs(duckClean - flatClean)).toBeLessThan(2);
    // The ducking effect: music is clearly quieter under dialogue...
    expect(duckDlg).toBeLessThan(duckClean - 3);
    // ...and that drop is caused by the duck flag, not the content.
    expect(duckDlg).toBeLessThan(flatDlg - 3);
  }, 120_000);
});

describe('sound design: voice cleanup', () => {
  it('a cleaned-up voice clip loses its rumble and keeps the voice band, in a real ffmpeg render', () => {
    ff('-f', 'lavfi', '-i', `aevalsrc=exprs='0.3*sin(2*PI*25*t)+0.2*sin(2*PI*1000*t)':s=48000:d=3`, 'rumble.wav');
    const voice = new Map<string, RenderAsset>([['v', { id: 'v', path: 'rumble.wav', kind: 'audio', hasVideo: false, hasAudio: true, duration: 3 }]]);
    const mix = (denoise: boolean, out: string) => {
      const tl = TimelineSchema.parse({ fps: FPS, width: 320, height: 180, tracks: [
        { id: 'a1', kind: 'dialogue', name: 'Dialogue', clips: [makeClip({ type: 'media', assetId: 'v', start: 0, duration: F(3), denoise })] },
      ] });
      const plan = buildRenderPlan(tl, voice, { width: 320, height: 180, fps: FPS, preset: 'ultrafast', crf: 30, audioKbps: 192, burnCaptions: false, assPath: 'subs.ass', output: out });
      execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...plan.inputs, '-filter_complex', plan.filter, ...plan.outputArgs], { cwd: dir });
    };
    const band = (file: string, f: number) => {
      const r = spawnSync('ffmpeg', ['-hide_banner', '-nostats', '-ss', '1', '-t', '1.5', '-i', file, '-af', `bandpass=f=${f}:width_type=h:width=${f / 2},volumedetect`, '-f', 'null', '-'], { cwd: dir, encoding: 'utf8' });
      return Number(/mean_volume:\s*(-?[\d.]+) dB/.exec(r.stderr)![1]);
    };
    mix(false, 'raw.mp4');
    mix(true, 'clean.mp4');
    expect(band('clean.mp4', 25)).toBeLessThan(band('raw.mp4', 25) - 10);
    expect(band('clean.mp4', 1000)).toBeGreaterThan(band('raw.mp4', 1000) - 15);
  }, 120_000);
});
