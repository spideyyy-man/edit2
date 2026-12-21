import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { AssetRow, Ctx } from '../../http';
import { SFX_LENGTH, synthSfx, type SfxKind } from '../../media/sfxSynth';
import type { Providers } from '../../providers';
import { downloadStock, stockProviders, type StockProvider } from '../../providers/stock';
import { rethrowIfLimit } from '../../claude/controller';
import { findClip, fitClip } from './broll';
import { ingestGenerated, projectFrame } from './compose';
import { dependentKeys, getStages, invalidateStages, logEvent, upstreamOutputs, type ExecCtx, type ProductionRow, type StageRow } from './engine';
import { isCrew } from '../crew/voice';
import { remixCrewSound } from '../crew/sound';
import { ITEM_STAGES, readItems, swapSource, writeItems, type ItemDecision, type ItemSource, type StageItem } from '@cutroom/shared';
import { remaking, scoreTake } from './stages';
import type { StockRef } from './stocktoken';

/**
 * Approve, remove, swap or redo one cutaway, music track or sound effect (spec 2026-12-19 §1). The change is made in
 * the stage's outputs, as a scene re-make is; only the stages that use the item are reset, and only if this one was approved.
 */

export type ItemChange =
  | { action: 'approve' | 'remove' | 'restore' }
  | { action: 'swap'; assetId: string }
  | { action: 'swap'; ref: StockRef }
  | { action: 'swap'; effect: SfxKind }
  | { action: 'redo'; query?: string };

export interface ItemDeps { stock?: StockProvider[] }
type Result = { ok: true } | { ok: false; reason: string };
type Edit = (item: StageItem) => StageItem;

const DECISION: Record<'approve' | 'remove' | 'restore', ItemDecision> = { approve: 'approved', remove: 'removed', restore: 'pending' };
const NOUN: Record<string, string> = { broll: 'cutaway', music: 'music track', sound: 'sound effect' };
/** Effects that end on the cut they announce; every other one starts on it. */
const LEADS_IN = new Set<string | undefined>(['whoosh', 'riser']);

class Refused extends Error {}

export async function changeItem(ctx: Ctx, providers: Providers, production: ProductionRow, stageKey: string, itemId: string, change: ItemChange, deps: ItemDeps = {}): Promise<Result> {
  const stages = await getStages(ctx, production.id);
  const stage = stages.find((s) => s.stage_key === stageKey);
  if (!stage || !ITEM_STAGES.includes(stageKey)) return { ok: false, reason: 'This stage has no items to approve.' };
  if (production.status === 'cancelled') return { ok: false, reason: 'The production is cancelled.' };
  if (stage.status !== 'AWAITING_APPROVAL' && stage.status !== 'APPROVED') return { ok: false, reason: `"${stage.title}" is not ready for your review yet.` };
  const dependents = dependentKeys(stages, stageKey);
  const busy = stages.find((s) => s.status === 'PROCESSING' && dependents.has(s.stage_key));
  if (busy) return { ok: false, reason: `"${busy.title}" is running on this; wait for it to finish.` };
  if (remaking.has(production.id)) return { ok: false, reason: 'Something in this production is already being re-made; wait for it to finish.' };
  const item = readItems(stageKey, stage.outputs).find((i) => i.id === itemId);
  if (!item) return { ok: false, reason: `That ${NOUN[stageKey]} is no longer in this stage.` };

  const crewSound = stageKey === 'sound' && isCrew(production);
  const decision = change.action === 'swap' || change.action === 'redo' ? null : DECISION[change.action];
  const mark: Edit = (i) => ({ ...i, decision: decision! });
  const did = { approve: 'approved', remove: 'removed', restore: 'put back', swap: 'swapped', redo: 'made again' }[change.action];
  if (decision && (item.decision === 'removed') === (decision === 'removed')) return save(ctx, production, stage, itemId, mark, did, []); // in the film, or out of it, as before
  if (decision && !crewSound) return save(ctx, production, stage, itemId, mark, did, usedBy(stageKey, true));

  remaking.add(production.id); // this takes a while: the stage must not be decided or re-run under it
  const dir = path.join(ctx.cfg.tmpDir, `item-${crypto.randomBytes(4).toString('hex')}`);
  try {
    await fsp.mkdir(dir, { recursive: true });
    const edit = change.action === 'redo' ? await redo(ctx, providers, production, stages, stage, item, change.query, dir, deps)
      : change.action === 'swap' ? await swap(ctx, production, stageKey, item, change, dir) : mark;
    // A crew film hears its effects through one stem, so that is mixed again (without Claude) before the change is kept.
    const mixed = crewSound ? await remix(ctx, production, stages, readItems(stageKey, stage.outputs).map((i) => (i.id === itemId ? edit(i) : i))) : undefined;
    return await save(ctx, production, stage, itemId, edit, did, usedBy(stageKey, false), mixed);
  } catch (e) {
    rethrowIfLimit(e);
    if (e instanceof Refused) return { ok: false, reason: e.message };
    throw e;
  } finally {
    remaking.delete(production.id);
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/** The stages to reset when an approved item changes. The effects are cued on the cutaways, so they follow when one comes or goes. */
const usedBy = (stageKey: string, comesOrGoes: boolean) => [...(stageKey === 'broll' && comesOrGoes ? ['sound'] : []), 'compose', 'qc', 'export'];

/** Applies `edit` to the item as it is now, under a row lock, so two quick decisions never overwrite each other. */
async function save(ctx: Ctx, production: ProductionRow, stage: StageRow, itemId: string, edit: Edit, did: string, resets: string[], more: object = {}): Promise<Result> {
  const key = stage.stage_key;
  const saved = await ctx.db.tx(async (t) => {
    const [now] = await t.query<StageRow>('SELECT * FROM production_stages WHERE id=$1 FOR UPDATE', [stage.id]);
    if (!now || now.version !== stage.version || now.status !== stage.status) return null;
    const items = readItems(key, now.outputs);
    const at = items.findIndex((i) => i.id === itemId);
    if (at < 0) return null;
    items[at] = edit(items[at]!);
    const outputs = JSON.stringify({ ...writeItems(key, now.outputs ?? {}, items), ...more });
    await t.query('UPDATE production_stages SET outputs=$2, updated_at=now() WHERE id=$1', [now.id, outputs]);
    await t.query('UPDATE production_stage_versions SET outputs=$3 WHERE stage_id=$1 AND version=$2', [now.id, now.version, outputs]); // so restoring this version brings the choices back
    return items[at]!;
  });
  if (!saved) return { ok: false, reason: `"${stage.title}" changed meanwhile, so nothing was saved. Try again.` };
  const what = `${NOUN[key]}${saved.atSec === undefined ? '' : ` at ${Number(saved.atSec).toFixed(1)} s`}`;
  await logEvent(ctx, production.id, key, 'info', `One ${what} ${did}.`);
  if (stage.status === 'APPROVED' && resets.length) await invalidateStages(ctx, production.id, resets, `One ${what} ${did}`);
  return { ok: true };
}

async function remix(ctx: Ctx, production: ProductionRow, stages: StageRow[], items: StageItem[]) {
  const picture = stages.find((s) => s.stage_key === 'edit')?.outputs?.filmAssetId;
  if (typeof picture !== 'string') throw new Refused('The edit has no film to put the sound under.');
  try {
    return await remixCrewSound(ctx, production, items, picture, AbortSignal.timeout(10 * 60_000));
  } catch (e) {
    throw new Refused(`The sound could not be mixed with that change, so it was not kept: ${(e as Error).message}`);
  }
}

const recordAsset = (ctx: Ctx, production: ProductionRow, stageKey: string, assetId: string, provider: string, source: 'real' | 'rule', meta: object) =>
  ctx.db.query('INSERT INTO production_assets(production_id, stage_key, asset_id, provider, source, meta) VALUES ($1,$2,$3,$4,$5,$6)', [production.id, stageKey, assetId, provider, source, JSON.stringify(meta)]);

/** The music stage names where its track came from `source`; the other two say `provider`. */
const from = (stageKey: string, provider: string) => (stageKey === 'music' ? { source: provider } : { provider });

async function swap(ctx: Ctx, production: ProductionRow, stageKey: string, item: StageItem, change: Extract<ItemChange, { action: 'swap' }>, dir: string): Promise<Edit> {
  if ('effect' in change) {
    if (stageKey !== 'sound') throw new Refused('Only a sound effect can be swapped for another effect.');
    const file = path.join(dir, `${change.effect}.wav`);
    await synthSfx(ctx.cfg, change.effect, file);
    const { assetId } = await ingestGenerated(ctx, production.project_id, file, `SFX — ${change.effect}`, 'sfx');
    await recordAsset(ctx, production, stageKey, assetId, 'local:sfx-synth', 'rule', { kind: 'sfx', effect: change.effect });
    return (i) => retime(i, { assetId, kind: change.effect, label: `SFX ${change.effect}` }, SFX_LENGTH[change.effect]);
  }
  if ('ref' in change) {
    const { ref } = change;
    const fits = stageKey === 'broll' ? ref.kind === 'video' || ref.kind === 'image' : stageKey === 'music' && ref.kind === 'music';
    if (!fits) throw new Refused(`A ${ref.kind} cannot stand in for a ${NOUN[stageKey]}.`);
    let file: string;
    try { file = await downloadStock(ctx.cfg, ref.downloadUrl, dir); } catch (e) { throw new Refused(`That one could not be downloaded: ${(e as Error).message}`); }
    if (stageKey === 'broll') {
      const { width, height, settings } = await projectFrame(ctx, production.project_id);
      const out = path.join(dir, 'fitted.mp4');
      await fitClip(ctx.cfg, file, ref.kind as 'video' | 'image', { width, height, fps: settings.fps, durationSec: item.durationSec ?? 2.5 }, out);
      file = out;
    }
    const { assetId } = await ingestGenerated(ctx, production.project_id, file, (ref.title || `${ref.provider} ${ref.kind}`).slice(0, 120), stageKey);
    const credit = { title: ref.title ?? undefined, author: ref.author ?? undefined, sourceUrl: ref.sourceUrl };
    await recordAsset(ctx, production, stageKey, assetId, ref.provider, 'real', { kind: stageKey, ...credit, license: ref.license });
    return (i) => swapSource(i, { assetId, ...from(stageKey, ref.provider), ...credit, licence: ref.license });
  }

  const earlier = item.alternates?.find((a) => a.assetId === change.assetId);
  const [asset] = await ctx.db.query<AssetRow>(`SELECT * FROM assets WHERE id=$1 AND project_id=$2 AND deleted_at IS NULL AND status='ready'`, [change.assetId, production.project_id]);
  if (!asset) throw new Refused('That file is not in this project, or is not ready yet.');
  if (stageKey === 'broll' ? asset.kind !== 'video' && asset.kind !== 'image' : asset.kind !== 'audio') throw new Refused(`"${asset.name}" cannot stand in for a ${NOUN[stageKey]}.`);
  const seconds = Number(asset.metadata.duration) || 0;
  if (earlier) return (i) => (earlier.durationSec === undefined ? swapSource(i, earlier) : { ...retime(i, earlier, earlier.durationSec), atSec: earlier.atSec });
  // A file that came from stock keeps its credit.
  const [made] = await ctx.db.query<{ provider: string; meta: { title?: string; author?: string; sourceUrl?: string; license?: string } }>(
    `SELECT provider, meta FROM production_assets WHERE production_id=$1 AND asset_id=$2 ORDER BY created_at DESC LIMIT 1`, [production.id, asset.id]);
  const next: ItemSource = {
    assetId: asset.id, ...from(stageKey, made?.provider ?? 'uploaded'), title: made?.meta.title ?? asset.name, author: made?.meta.author, sourceUrl: made?.meta.sourceUrl, licence: made?.meta.license,
    ...(stageKey === 'sound' ? { label: `SFX ${asset.name}`.slice(0, 120) } : {}),
  };
  return (i) => (stageKey === 'sound' ? retime(i, next, Math.min(3, seconds || 3)) : swapSource(i, next));
}

/** A swapped effect stays on the cut it belongs to: one that leads in ends there, any other starts there. */
export function retime(item: StageItem, next: ItemSource, seconds: number): StageItem {
  const start = item.atSec ?? 0;
  const cut = LEADS_IN.has(item.kind) ? start + (item.durationSec ?? 0) : start;
  const swapped = swapSource(item, next);
  if (swapped === item) return item;
  // Its old time and length go with the old effect, so putting that one back is exact.
  const alternates = swapped.alternates!.map((a) => (a.assetId === item.assetId ? { ...a, atSec: item.atSec, durationSec: item.durationSec } : a));
  return { ...swapped, alternates, atSec: Math.max(0, LEADS_IN.has(next.kind) ? cut - seconds : cut), durationSec: seconds };
}

async function redo(
  ctx: Ctx, providers: Providers, production: ProductionRow, stages: StageRow[], stage: StageRow, item: StageItem, asked: string | undefined, dir: string, deps: ItemDeps,
): Promise<Edit> {
  const signal = AbortSignal.timeout(10 * 60_000); // the request waits for this; a stuck search must not hold it forever
  if (stage.stage_key === 'broll') {
    const query = asked ?? (item.query as string | undefined);
    if (!query) throw new Refused('Say what to search for.');
    if (providers.connect) throw new Refused(providers.connect);
    const stock = (deps.stock ?? stockProviders(ctx.cfg)).filter((p) => p.kinds.includes('video') || p.kinds.includes('image'));
    if (!stock.length) throw new Refused('No stock source is on (PEXELS_API_KEY or MEDIA_REMOTE_ENABLED=true). Swap in a clip of your own instead.');
    const { width, height, settings } = await projectFrame(ctx, production.project_id);
    const out = path.join(dir, 'cutaway.mp4');
    const exclude = [item, ...(item.alternates ?? [])].map((s) => s.sourceUrl).filter((u): u is string => !!u);
    // The person's own words decide the pick; without them it is judged against the spoken line, as the stage did.
    const { clip, reason } = await findClip({ cfg: ctx.cfg, ctl: providers.claude, providers: stock, frame: { width, height, fps: settings.fps }, dir, signal, exclude },
      query, asked ?? String(item.line ?? query), item.durationSec ?? 2.5, out);
    if (!clip) throw new Refused(`Nothing else fit "${query}": ${reason}.`);
    const c = clip.candidate;
    const { assetId } = await ingestGenerated(ctx, production.project_id, out, `B-roll — ${c.title ?? c.provider}`.slice(0, 120), 'broll');
    const credit = { title: c.title ?? undefined, author: c.author ?? undefined, sourceUrl: c.sourceUrl };
    await recordAsset(ctx, production, 'broll', assetId, c.provider, 'real', { kind: 'broll', ...credit, license: c.license, atSec: item.atSec, regenerated: true });
    return (i) => ({ ...swapSource(i, { assetId, provider: c.provider, ...credit, licence: c.license }), query });
  }
  if (stage.stage_key === 'music') {
    const take = (Number(item.take) || 0) + 1;
    const ec: ExecCtx = {
      ctx, providers, production, stage, signal, upstream: upstreamOutputs(stages),
      log: (m, l = 'info') => logEvent(ctx, production.id, 'music', l, m), progress: async () => {},
    };
    const made = await scoreTake(ec, take);
    if (made.skip) throw new Refused(made.skipReason ?? 'This track cannot be made again.');
    const { assetId, source, remote, spec } = made.outputs as unknown as ItemSource;
    await recordAsset(ctx, production, 'music', assetId, source!, 'rule', { spec, regenerated: true });
    return (i) => ({ ...swapSource(i, { assetId, source, remote, spec }), take });
  }
  throw new Refused('Sound effects are not made again: swap this one for another effect.');
}
