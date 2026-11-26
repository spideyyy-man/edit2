import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Deterministic real media generated with ffmpeg. "Speech" = noise gated by two incommensurate rhythms
// (non-periodic over the clip) with a 2 s pause at 4-6 s, so sync and silence detection have real signal.
const gate = (shift: number) => {
  const t = `(t-${shift})`;
  return `if(lt(mod(${t}\\,1.3)\\,0.6)*lt(mod(${t}\\,1.7)\\,1.1)*not(between(${t}\\,4\\,6))*gte(${t}\\,0)\\,random(0)*0.6\\,0)`;
};

export function makeFixtures(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  const ff = (...args: string[]) => execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args]);
  const files = {
    video: path.join(dir, 'interview.mp4'),
    clean: path.join(dir, 'voiceover.wav'),
    broll: path.join(dir, 'coffee-beans.mp4'),
    logo: path.join(dir, 'logo.png'),
    srt: path.join(dir, 'voiceover.srt'),
    fake: path.join(dir, 'not-a-video.mp4'),
  };
  if (!fs.existsSync(files.video))
    ff('-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=10', '-f', 'lavfi', '-i', `aevalsrc=exprs='${gate(0)}':s=48000:d=10`,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', files.video);
  // Clean audio started 0.75 s before the camera: audioTime = videoTime + 0.75.
  if (!fs.existsSync(files.clean)) ff('-f', 'lavfi', '-i', `aevalsrc=exprs='0.5*${gate(0.75)}':s=48000:d=11`, files.clean);
  if (!fs.existsSync(files.broll))
    ff('-f', 'lavfi', '-i', 'color=c=0x6b3e1f:size=640x360:rate=30:duration=6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', files.broll);
  if (!fs.existsSync(files.logo)) ff('-f', 'lavfi', '-i', 'color=c=white:size=200x100', '-frames:v', '1', files.logo);
  // Transcript in clean-audio time.
  fs.writeFileSync(files.srt, '1\n00:00:00,750 --> 00:00:03,500\nWe roast the coffee beans every morning.\n\n2\n00:00:06,800 --> 00:00:10,500\nThen we brew it fresh for you.\n');
  fs.writeFileSync(files.fake, 'this is plain text pretending to be a video\n'.repeat(50));
  return files;
}
