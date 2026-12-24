import { z } from 'zod';
import {
  ANIMATIONS, EditError, GRAPHIC_TEMPLATES, TextStyleSchema, findClip, moveClip, removeClip, trimClip, updateClip, validateTimeline,
  type Clip, type Timeline, type Track,
} from '@cutroom/shared';
import type { ClaudeController } from '../claude/controller';
import type { ProjectSettings } from '@cutroom/shared';
import { briefBlock } from './creative';

// Natural-language revision of the canonical timeline. Claude only PROPOSES structured operations;
// this module validates them and applies them all-or-nothing through the shared edit functions, so a
// revision can never produce a timeline the manual editor couldn't, and never touches source media.

const Sec = z.number().finite().min(0).max(24 * 3600);
const Style = TextStyleSchema.partial();

export const RevisionOpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('update'), clipId: z.string().max(64),
    volume: z.number().min(0).max(4).optional(), fadeInSec: Sec.optional(), fadeOutSec: Sec.optional(),
    text: z.string().max(2000).optional(), template: z.enum(GRAPHIC_TEMPLATES).optional(), animation: z.enum(ANIMATIONS).optional(),
    style: Style.optional(),
  }).strict(),
  z.object({ op: z.literal('remove'), clipId: z.string().max(64) }).strict(),
  z.object({ op: z.literal('move'), clipId: z.string().max(64), startSec: Sec }).strict(),
  z.object({ op: z.literal('trim'), clipId: z.string().max(64), edge: z.enum(['start', 'end']), atSec: Sec }).strict(),
  z.object({
    op: z.literal('track'), trackId: z.string().max(64),
    volume: z.number().min(0).max(4).optional(), muted: z.boolean().optional(), duck: z.boolean().optional(),
  }).strict(),
  z.object({ op: z.literal('captionStyle'), style: Style }).strict(),
]);
export type RevisionOp = z.infer<typeof RevisionOpSchema>;

/** Volume range allowed on protected audio: audible adjustments only, never silenced or doubled. */
const SAFE_VOL = { min: 0.5, max: 2 };

/**
 * Clips that carry the production's original audio or its sync, which a revision may only make a
 * little louder or quieter: narration/dialogue clips, footage with its own audio, and all footage when
 * separate clean audio is synced to it (moving or trimming either would desynchronise them).
 */
export function protectedClipIds(tl: Timeline, assetsWithAudio: Set<string>): Set<string> {
  const ids = new Set<string>();
  const hasDialogue = tl.tracks.some((t) => t.kind === 'dialogue' && t.clips.length > 0);
  for (const t of tl.tracks) for (const c of t.clips) {
    if (t.kind === 'dialogue') ids.add(c.id);
    else if (t.kind === 'video' && c.type === 'media' && (hasDialogue || (c.assetId && assetsWithAudio.has(c.assetId)))) ids.add(c.id);
  }
  return ids;
}

const isProtectedTrack = (t: Track, prot: Set<string>) => t.kind === 'dialogue' || t.clips.some((c) => prot.has(c.id));

function labelOf(c: Clip, names: Map<string, string>): string {
  const name = c.label || (c.assetId ? names.get(c.assetId) : '') || (c.text ? `"${c.text.slice(0, 40)}"` : '') || c.id;
  return name.slice(0, 80);
}

/**
 * Applies the operations in order. Throws EditError (with a plain reason) on the first one that is
 * unknown, unsafe or would break the timeline; the input timeline is never mutated.
 */
export function applyRevision(tl: Timeline, ops: RevisionOp[], prot: Set<string>, names = new Map<string, string>()): { timeline: Timeline; applied: string[] } {
  const f = (s: number) => Math.round(s * tl.fps);
  const sec = (fr: number) => `${(fr / tl.fps).toFixed(1)}s`;
  const applied: string[] = [];
  let next = tl;
  for (const op of ops) {
    if (op.op === 'captionStyle') {
      next = { ...next, captionStyle: TextStyleSchema.parse({ ...next.captionStyle, ...op.style }) };
      applied.push(`Caption style: ${Object.keys(op.style).join(', ')}`);
      continue;
    }
    if (op.op === 'track') {
      const t = next.tracks.find((x) => x.id === op.trackId);
      if (!t) throw new EditError(`No track ${op.trackId}`);
      if (isProtectedTrack(t, prot)) {
        if (op.muted || op.duck !== undefined) throw new EditError(`The ${t.name} track carries the original audio; it can't be muted or ducked.`);
        if (op.volume !== undefined && (op.volume < SAFE_VOL.min || op.volume > SAFE_VOL.max))
          throw new EditError(`The ${t.name} track carries the original audio; its volume can only go between ${SAFE_VOL.min}x and ${SAFE_VOL.max}x.`);
      }
      const patch = { ...(op.volume !== undefined && { volume: op.volume }), ...(op.muted !== undefined && { muted: op.muted }), ...(op.duck !== undefined && { duck: op.duck }) };
      next = { ...next, tracks: next.tracks.map((x) => (x.id === t.id ? { ...x, ...patch } : x)) };
      applied.push(`${t.name} track: ${Object.entries(patch).map(([k, v]) => `${k} ${v}`).join(', ')}`);
      continue;
    }
    const found = findClip(next, op.clipId);
    if (!found) throw new EditError(`No clip ${op.clipId}`);
    const c = found.clip;
    const name = labelOf(c, names);
    if (prot.has(c.id)) {
      const keys = Object.keys(op).filter((k) => k !== 'op' && k !== 'clipId');
      if (op.op !== 'update' || keys.some((k) => k !== 'volume'))
        throw new EditError(`${name} carries the original audio or its sync, so it can't be ${op.op === 'update' ? 'restyled' : `${op.op}d`}; only its volume can change.`);
      if (op.volume !== undefined && (c.volume === 0 || op.volume < SAFE_VOL.min || op.volume > SAFE_VOL.max))
        throw new EditError(c.volume === 0 ? `${name} is muted on purpose (its audio is replaced); it stays muted.`
          : `${name} carries the original audio; its volume can only go between ${SAFE_VOL.min}x and ${SAFE_VOL.max}x.`);
    }
    switch (op.op) {
      case 'update': {
        const { op: _o, clipId: _c, fadeInSec, fadeOutSec, style, ...rest } = op;
        const patch: Partial<Clip> = { ...rest };
        if (fadeInSec !== undefined) patch.fadeIn = Math.min(f(fadeInSec), c.duration);
        if (fadeOutSec !== undefined) patch.fadeOut = Math.min(f(fadeOutSec), c.duration);
        if (style) patch.style = { ...(c.style ?? {}), ...style };
        if ((patch.text !== undefined || style || patch.template) && c.type !== 'text') throw new EditError(`${name} has no text to change.`);
        if (patch.text !== undefined && patch.text !== c.text) patch.words = undefined; // the timed words are the old text's
        next = updateClip(next, c.id, patch);
        applied.push(`${name}: ${[...Object.keys(rest), ...(fadeInSec !== undefined ? ['fade in'] : []), ...(fadeOutSec !== undefined ? ['fade out'] : []), ...(style ? ['style'] : [])].join(', ')}`);
        break;
      }
      case 'remove': next = removeClip(next, c.id); applied.push(`Removed ${name}`); break;
      case 'move': next = moveClip(next, c.id, f(op.startSec)); applied.push(`Moved ${name} to ${sec(f(op.startSec))}`); break;
      case 'trim': next = trimClip(next, c.id, op.edge, f(op.atSec)); applied.push(`Trimmed the ${op.edge} of ${name} to ${sec(f(op.atSec))}`); break;
    }
  }
  const problems = validateTimeline(next);
  if (problems.length) throw new EditError(problems[0]!);
  return { timeline: next, applied };
}

/** The timeline as the editor sees it, in seconds, with protected clips marked. */
export function describeTimeline(tl: Timeline, prot: Set<string>, names: Map<string, string>): string {
  const s = (fr: number) => Math.round((fr / tl.fps) * 100) / 100;
  return JSON.stringify({
    fps: tl.fps, size: `${tl.width}x${tl.height}`, captionStyle: tl.captionStyle,
    tracks: tl.tracks.map((t) => ({
      id: t.id, kind: t.kind, name: t.name, volume: t.volume, muted: t.muted, duck: t.duck,
      clips: t.clips.map((c) => ({
        id: c.id, type: c.type, name: labelOf(c, names), startSec: s(c.start), durationSec: s(c.duration), volume: c.volume,
        ...(c.text ? { text: c.text.slice(0, 200) } : {}), ...(c.template ? { template: c.template } : {}),
        ...(c.fadeIn ? { fadeInSec: s(c.fadeIn) } : {}), ...(c.fadeOut ? { fadeOutSec: s(c.fadeOut) } : {}),
        ...(prot.has(c.id) ? { protected: true } : {}),
      })),
    })),
  });
}

export interface RevisionProposal { ok: boolean; reason: string; explanation: string; ops: RevisionOp[] }

/** Asks Claude to turn a person's request into operations. Nothing is applied here. */
export async function proposeRevision(
  ctl: ClaudeController | null,
  input: { instruction: string; timeline: string; settings: ProjectSettings },
  signal?: AbortSignal,
): Promise<RevisionProposal> {
  if (!ctl) return { ok: false, reason: 'Local Claude Code is not available. Install/sign in to Claude Code to revise by description.', explanation: '', ops: [] };
  const prompt = [
    'You are the video editor on this production. Turn the request below into timeline operations.',
    'Change only what the request asks for. Times are in seconds. Use only the clip and track ids given.',
    'Clips marked "protected" carry the original narration, footage audio or its sync: never remove, move or trim them;',
    `you may only set their volume between ${SAFE_VOL.min} and ${SAFE_VOL.max}, and never un-mute one whose volume is 0.`,
    'If the request needs something these operations cannot do (new footage, a new script), return no ops and say what is needed.',
    '',
    briefBlock(input.settings),
    '',
    `Request: """${input.instruction.slice(0, 1000)}"""`,
    '',
    `Timeline (JSON):\n${input.timeline}`,
    '',
    'Operations (JSON objects):',
    '{"op":"update","clipId":"…","volume"?:0-4,"fadeInSec"?:n,"fadeOutSec"?:n,"text"?:"…","template"?:"title|lowerThird|callout|kinetic|highlight|caption|plain","animation"?:"none|fade|slideUp|pop|typewriter|wordByWord","style"?:{"font"?,"size"?,"color"?:"#RRGGBB","accent"?,"background"?,"bold"?,"y"?:0-1}}',
    '{"op":"remove","clipId":"…"}  {"op":"move","clipId":"…","startSec":n}  {"op":"trim","clipId":"…","edge":"start|end","atSec":n}',
    '{"op":"track","trackId":"…","volume"?:0-4,"muted"?:bool,"duck"?:bool}  {"op":"captionStyle","style":{…same keys as style…}}',
    '',
    'Reply with ONLY a JSON object, no markdown fences: {"explanation":"<one or two sentences for the client>","ops":[…]}',
  ].join('\n');
  const { data, result } = await ctl.runJson<{ explanation?: unknown; ops?: unknown }>(prompt, { model: 'claude-sonnet-5-6', timeoutMs: 180_000, signal });
  if (!data) return { ok: false, reason: result.error || 'Claude Code returned no usable revision.', explanation: '', ops: [] };
  const ops = z.array(RevisionOpSchema).max(40).safeParse(data.ops ?? []);
  if (!ops.success) return { ok: false, reason: `Claude proposed an operation EDIT2 cannot apply (${ops.error.issues[0]?.message ?? 'invalid'}).`, explanation: '', ops: [] };
  return { ok: true, reason: `Proposed by local Claude Code (${result.model ?? 'claude-sonnet-5-6'}).`, explanation: String(data.explanation ?? '').slice(0, 1000), ops: ops.data };
}
