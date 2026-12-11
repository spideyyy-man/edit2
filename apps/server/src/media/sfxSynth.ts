import type { Config } from '../config';
import { ffmpeg } from './ffmpeg';

/**
 * Sound effects synthesised offline with ffmpeg's lavfi sources (noise sweeps, decaying sines):
 * deterministic, licence-free and needing no network. Stands in for a bundled CC0 set.
 */

export const SFX_KINDS = ['whoosh', 'impact', 'riser', 'click', 'shimmer', 'swell'] as const;
export type SfxKind = (typeof SFX_KINDS)[number];

/** Natural length of each effect, seconds. */
export const SFX_LENGTH: Record<SfxKind, number> = { whoosh: 0.7, impact: 1.0, riser: 2.0, click: 0.15, shimmer: 1.4, swell: 2.0 };

function source(kind: SfxKind, d: number): string {
  const D = d.toFixed(3);
  switch (kind) {
    // band-limited pink noise swelling in and out
    case 'whoosh': return `anoisesrc=d=${D}:c=pink:r=48000:a=0.8,highpass=f=300,lowpass=f=6000,volume='pow(sin(PI*t/${D}),2)':eval=frame`;
    // a low sine dropping in pitch, decaying fast
    case 'impact': return `aevalsrc='0.9*sin(2*PI*(45+90*exp(-14*t))*t)*exp(-5*t)':s=48000:d=${D}`;
    // a rising sweep, getting louder towards the end
    case 'riser': return `aevalsrc='0.5*sin(2*PI*(180+700*t/${D})*t)*(t/${D})':s=48000:d=${D}`;
    case 'click': return `aevalsrc='0.9*sin(2*PI*2200*t)*exp(-70*t)':s=48000:d=${D}`;
    // three high partials with a quick attack and a soft tail
    case 'shimmer': return `aevalsrc='0.25*(sin(2*PI*1760*t)+sin(2*PI*2637*t)+sin(2*PI*3520*t))*exp(-2.5*t)*(1-exp(-40*t))':s=48000:d=${D}`;
    case 'swell': return `aevalsrc='0.35*(sin(2*PI*220*t)+sin(2*PI*330*t)+sin(2*PI*440*t))*pow(sin(PI*t/${D}),2)':s=48000:d=${D}`;
  }
}

/** Writes a stereo 48 kHz WAV of the effect, exactly `durationSec` long. */
export async function synthSfx(cfg: Config, kind: SfxKind, out: string, durationSec = SFX_LENGTH[kind]): Promise<void> {
  await ffmpeg(cfg, ['-f', 'lavfi', '-i', source(kind, durationSec), '-t', durationSec.toFixed(3), '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le', out], { timeoutMs: 60_000 });
}
