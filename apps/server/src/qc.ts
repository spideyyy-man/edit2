import { clipEnd, isAudioTrack, validateTimeline, type Timeline } from '@cutroom/shared';
import type { AssetRow, Ctx } from './http';
import { resolveStyle } from './render/plan';
import { uncovered } from './render/render';

export interface QcIssue {
  severity: 'error' | 'warning' | 'info';
  stage: 'import' | 'analysis' | 'sync' | 'roughcut' | 'captions' | 'sound' | 'timeline' | 'export';
  message: string;
  clipId?: string;
  at?: number; // seconds
}

/** Fast pre-export checks over project data (no media decoding). Post-render checks live in render.ts. */
export async function projectQc(ctx: Ctx, projectId: string, tl: Timeline): Promise<QcIssue[]> {
  const issues: QcIssue[] = [];
  const fps = tl.fps;
  const assets = new Map((await ctx.db.query<AssetRow>('SELECT * FROM assets WHERE project_id=$1', [projectId])).map((a) => [a.id, a]));
  const analysis = await ctx.db.query<{ asset_id: string; kind: string; data: any }>(
    `SELECT r.asset_id, r.kind, r.data FROM analysis_results r JOIN assets a ON a.id=r.asset_id WHERE a.project_id=$1 AND r.kind IN ('quality','loudness')`, [projectId]);
  const syncs = await ctx.db.query<{ video_asset_id: string; audio_asset_id: string; approved: boolean; confidence: number | null }>(
    'SELECT video_asset_id, audio_asset_id, approved, confidence FROM sync_records WHERE project_id=$1', [projectId]);

  const duration = Math.max(0, ...tl.tracks.flatMap((t) => t.clips.map(clipEnd))) / fps;
  if (duration === 0) issues.push({ severity: 'error', stage: 'timeline', message: 'The timeline is empty. Create a rough cut or add clips.' });
  for (const p of validateTimeline(tl)) issues.push({ severity: 'error', stage: 'timeline', message: p });

  for (const track of tl.tracks)
    for (const c of track.clips) {
      if (c.type !== 'media' || !c.assetId) continue;
      const a = assets.get(c.assetId);
      const at = c.start / fps;
      if (!a || (a as { deleted_at?: unknown }).deleted_at) {
        issues.push({ severity: 'error', stage: 'import', message: `Clip at ${at.toFixed(1)} s on ${track.name} uses a deleted file`, clipId: c.id, at });
        continue;
      }
      if (a.status !== 'ready') issues.push({ severity: 'error', stage: 'import', message: `"${a.name}" is ${a.status}`, clipId: c.id, at });
      const srcDur = Number(a.metadata.duration ?? 0);
      if (a.kind !== 'image' && (c.sourceIn + c.duration) / fps > srcDur + 0.05)
        issues.push({ severity: 'warning', stage: 'timeline', message: `Clip "${a.name}" at ${at.toFixed(1)} s runs past the end of its source`, clipId: c.id, at });
      const q = analysis.find((r) => r.asset_id === a.id && r.kind === 'quality')?.data as { black: { start: number; end: number }[]; frozen: { start: number; end: number }[] } | undefined;
      const s0 = c.sourceIn / fps, s1 = (c.sourceIn + c.duration) / fps;
      for (const b of q?.black ?? []) if (b.start < s1 && b.end > s0 && !track.hidden)
        issues.push({ severity: 'warning', stage: 'analysis', message: `Black frames in "${a.name}" at source ${b.start.toFixed(1)} s are used in the edit`, clipId: c.id, at });
      for (const f of q?.frozen ?? []) if (f.start < s1 && f.end > s0 && !track.hidden && track.kind !== 'graphics')
        issues.push({ severity: 'info', stage: 'analysis', message: `Frozen/static picture in "${a.name}" at source ${f.start.toFixed(1)} s`, clipId: c.id, at });
      const loud = analysis.find((r) => r.asset_id === a.id && r.kind === 'loudness')?.data as { clipping: boolean; maxDb: number } | undefined;
      if (loud?.clipping && c.volume > 0 && (isAudioTrack(track.kind) || track.kind === 'video'))
        issues.push({ severity: 'warning', stage: 'sound', message: `"${a.name}" peaks at ${loud.maxDb} dB (source clipping)`, clipId: c.id, at });
    }

  // Sync: dialogue from a separate recording should have an approved alignment.
  const dlg = tl.tracks.filter((t) => t.kind === 'dialogue').flatMap((t) => t.clips);
  const vids = new Set(tl.tracks.filter((t) => t.kind === 'video').flatMap((t) => t.clips.map((c) => c.assetId)));
  for (const aid of new Set(dlg.map((c) => c.assetId))) {
    const s = syncs.find((x) => x.audio_asset_id === aid && vids.has(x.video_asset_id));
    if (!s && vids.size) issues.push({ severity: 'warning', stage: 'sync', message: `Dialogue "${assets.get(aid!)?.name ?? aid}" has no sync record with the video` });
    else if (s && !s.approved) issues.push({ severity: 'warning', stage: 'sync', message: `Sync for "${assets.get(aid!)?.name}" is not approved yet` });
    else if (s && s.confidence !== null && s.confidence < 0.3) issues.push({ severity: 'info', stage: 'sync', message: `Sync confidence is low (${Math.round(s.confidence * 100)}%); check lip sync in preview` });
  }

  for (const g of uncovered(tl)) if (g.end - g.start > 0.05)
    issues.push({ severity: 'warning', stage: 'timeline', message: `No picture from ${g.start.toFixed(2)} s to ${g.end.toFixed(2)} s (black)`, at: g.start });

  // Titles: half a second to notice one, then the captions' reading speed.
  // shortcut: a title split in two is timed as two, merge touching clips with the same text if that is ever reported.
  for (const c of tl.tracks.filter((t) => t.kind === 'graphics' && !t.hidden).flatMap((t) => t.clips)) {
    const text = c.type === 'text' ? (c.text ?? '').trim() : '';
    const secs = c.duration / fps, needs = 0.5 + text.length / 20;
    if (text && secs < needs - 0.05) issues.push({ severity: 'warning', stage: 'timeline', message: `"${text.length > 40 ? `${text.slice(0, 39)}…` : text}" at ${(c.start / fps).toFixed(1)} s is on screen for ${secs.toFixed(1)} s; reading it takes about ${needs.toFixed(1)} s`, clipId: c.id, at: c.start / fps });
  }

  const caps = tl.tracks.filter((t) => t.kind === 'caption' && !t.hidden).flatMap((t) => t.clips);
  for (const c of caps) {
    const secs = c.duration / fps;
    const cps = (c.text ?? '').length / secs;
    if (!c.text?.trim()) issues.push({ severity: 'warning', stage: 'captions', message: `Empty caption at ${(c.start / fps).toFixed(1)} s`, clipId: c.id });
    else if (cps > 20) issues.push({ severity: 'warning', stage: 'captions', message: `Caption at ${(c.start / fps).toFixed(1)} s is hard to read (${cps.toFixed(0)} chars/s)`, clipId: c.id, at: c.start / fps });
    const st = resolveStyle(tl, c);
    if (st.y > 0.95 || st.y < 0.05) issues.push({ severity: 'info', stage: 'captions', message: 'Captions sit outside the title-safe area', clipId: c.id });
    if (clipEnd(c) / fps > duration) issues.push({ severity: 'info', stage: 'captions', message: `Caption runs past the end of the video`, clipId: c.id });
  }
  if (!caps.length && duration > 0) issues.push({ severity: 'info', stage: 'captions', message: 'No captions. Most social video is watched muted.' });
  return issues;
}
