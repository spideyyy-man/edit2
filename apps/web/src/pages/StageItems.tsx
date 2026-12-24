import { useState } from 'react';
import { useMutation, useQuery } from '@tanstack/react-query';
import { Check, RefreshCw, Repeat2, RotateCcw, Trash2 } from 'lucide-react';
import { readItems, SFX_KINDS, type ItemSource, type StageItem } from '@cutroom/shared';
import { api, fileUrl, type Asset, type ProductionStage } from '../api';
import { toast } from '../store';
import { Badge, Button, cx, Dialog, Field, Input, Select, Thumb, fmtDur } from '../ui';
import type { StockResult } from './Production';

// One cutaway, music track or sound effect at a time: hear or see it, approve it, swap it, make it again or leave it out.

export interface ItemEditing {
  pid: string;
  projectId: string;
  /** Which stock searches are on. */
  stock: { footage: boolean; music: boolean };
  /** `done` runs once the server has taken the change, so a dialog keeps what was typed when it did not. */
  change: (stageKey: string, itemId: string, body: object, done?: () => void) => void;
}

type Key = 'broll' | 'music' | 'sound';
const NOUN: Record<Key, [string, string]> = { broll: ['cutaway', 'cutaways'], music: ['track', 'tracks'], sound: ['effect', 'effects'] };
const at = (i: StageItem) => (i.atSec === undefined ? '' : `at ${fmtDur(i.atSec)}`);
const nameOf = (s: ItemSource, fallback: string) => s.title ?? s.label ?? (s.source === 'local:score-synth' ? 'Synthesised score' : fallback);
const credit = (s: ItemSource) => {
  const who = s.provider ?? s.source ?? '';
  if (who === 'uploaded') return 'Your upload';
  if (who.startsWith('local:') || who.startsWith('crew:synth')) return 'Synthesised here';
  return [s.author, who, s.licence].filter(Boolean).join(' · ');
};

/** The project's files, shared with the media panel's query. Tells a still from a clip, and lists what can be swapped in. */
const useMedia = (projectId?: string) => useQuery({
  queryKey: ['prod-media', projectId], enabled: !!projectId,
  queryFn: () => api.get<{ assets: Asset[] }>(`/api/projects/${projectId}/assets`),
});

function Preview({ stageKey, assetId, image, label }: { stageKey: Key; assetId: string; image: boolean; label: string }) {
  if (stageKey !== 'broll') return <audio controls preload="none" src={fileUrl(assetId)} aria-label={label} className="w-full h-8" />;
  return image ? <a href={fileUrl(assetId)} target="_blank" rel="noreferrer" title="Open the full picture"><Thumb assetId={assetId} alt={label} className="w-full aspect-video object-contain bg-black" /></a>
    : <video controls muted playsInline preload="metadata" src={fileUrl(assetId)} aria-label={label} className="w-full aspect-video object-contain bg-black" />;
}

export function StageItems({ stage, busy, edit }: { stage: ProductionStage; busy: boolean; edit?: ItemEditing }) {
  const key = stage.stage_key as Key;
  const items = readItems(key, stage.outputs);
  const media = useMedia(edit?.projectId);
  const [swapping, setSwapping] = useState<string | null>(null);
  const [searching, setSearching] = useState<{ id: string; query: string } | null>(null);
  if (!items.length) return null;
  const can = !!edit && (stage.status === 'AWAITING_APPROVAL' || stage.status === 'APPROVED');
  const change = (id: string, body: object, done?: () => void) => edit!.change(key, id, body, done);
  const isImage = (id: string) => media.data?.assets.find((a) => a.id === id)?.kind === 'image';
  const live = items.filter((i) => i.decision !== 'removed');
  const approved = live.filter((i) => i.decision === 'approved').length;
  const [one, many] = NOUN[key];
  const target = items.find((i) => i.id === swapping);

  return (
    <div className="mt-3 flex flex-col gap-2">
      <p className="text-dim text-[12px]">
        {key === 'music' ? null : `${live.length} ${live.length === 1 ? one : many} in the film, ${approved} approved${items.length > live.length ? `, ${items.length - live.length} left out` : ''}. `}
        {can && `${key === 'music' ? 'An approved track' : 'Approved ones'} stay${key === 'music' ? 's' : ''} as ${key === 'music' ? 'it is' : 'they are'} when you ask for changes or run this stage again.`}
      </p>
      <ul aria-label={many} className={key === 'broll' ? 'grid grid-cols-1 sm:grid-cols-2 gap-2' : 'flex flex-col gap-2'}>
        {items.map((i, n) => {
          const gone = i.decision === 'removed', ok = i.decision === 'approved';
          const name = nameOf(i, `${one} ${n + 1}`), label = `${name} ${at(i)}`.trim();
          return (
            <li key={i.id} className={cx('border rounded-[var(--radius-sm)] overflow-hidden bg-canvas flex flex-col', ok ? 'border-ok/50' : 'border-line', gone && 'opacity-60')}>
              {/* An earlier version is only looked at, and has no media list to tell a still from a clip: its thumbnail works for both. */}
              {key === 'broll' && (edit ? <Preview stageKey={key} assetId={i.assetId} image={isImage(i.assetId)} label={label} />
                : <Thumb assetId={i.assetId} alt={label} className="w-full aspect-video object-contain bg-black" />)}
              <div className="p-2 flex flex-col gap-1.5 text-[12px]">
                <div className="flex items-center gap-1.5">
                  <span className="font-medium text-[13px] truncate flex-1" title={name}>{name}</span>
                  {ok && <Badge tone="ok">Approved</Badge>}
                  {gone && <Badge>Left out</Badge>}
                </div>
                {key !== 'broll' && <Preview stageKey={key} assetId={i.assetId} image={false} label={label} />}
                <span className="text-faint">{[at(i), i.durationSec !== undefined && `${Number(i.durationSec).toFixed(1)} s`, credit(i)].filter(Boolean).join(' · ')}</span>
                {typeof i.line === 'string' && <span className="text-dim line-clamp-2">“{i.line}”</span>}
                {can && (
                  <div className="flex flex-wrap gap-1.5">
                    {gone ? <Button size="sm" disabled={busy} aria-label={`Put back ${label}`} onClick={() => change(i.id, { action: 'restore' })}><RotateCcw size={13} />Put back</Button> : (
                      <>
                        <Button size="sm" disabled={busy} aria-pressed={ok} aria-label={`Approve ${label}`} onClick={() => change(i.id, { action: ok ? 'restore' : 'approve' })}><Check size={13} />{ok ? 'Approved' : 'Approve'}</Button>
                        <Button size="sm" disabled={busy} aria-label={`Swap ${label}`} onClick={() => setSwapping(i.id)}><Repeat2 size={13} />Swap</Button>
                        {key === 'broll' && edit.stock.footage && (
                          <Button size="sm" disabled={busy} aria-label={`Find another for ${label}`} onClick={() => setSearching({ id: i.id, query: typeof i.query === 'string' ? i.query : '' })}><RefreshCw size={13} />Find another</Button>
                        )}
                        {key === 'music' && i.source === 'local:score-synth' && <Button size="sm" disabled={busy} onClick={() => change(i.id, { action: 'redo' })}><RefreshCw size={13} />Another take</Button>}
                        <Button size="sm" variant="ghost" disabled={busy} aria-label={`Leave out ${label}`} onClick={() => change(i.id, { action: 'remove' })}><Trash2 size={13} />Leave out</Button>
                      </>
                    )}
                  </div>
                )}
              </div>
            </li>
          );
        })}
      </ul>

      {edit && (
        <Dialog open={!!searching} onClose={() => setSearching(null)} title="Find another clip"
          footer={<><Button onClick={() => setSearching(null)}>Cancel</Button>
            <Button variant="primary" busy={busy} disabled={!searching?.query.trim()} onClick={() => change(searching!.id, { action: 'redo', query: searching!.query.trim() }, () => setSearching(null))}>Search</Button></>}>
          <Field label="What should it show?" hint="Searches licensed stock for this one cutaway. The clip it replaces is kept under Swap.">
            <Input value={searching?.query ?? ''} onChange={(e) => setSearching((s) => s && { ...s, query: e.target.value })} maxLength={200} autoFocus placeholder="e.g. fishing boats at dawn" />
          </Field>
        </Dialog>
      )}
      {edit && (
        <Dialog open={!!target} onClose={() => setSwapping(null)} title={target ? `Swap ${nameOf(target, one)}` : 'Swap'} footer={<Button onClick={() => setSwapping(null)}>Cancel</Button>}>
          {target && <SwapChoices key={target.id} stageKey={key} item={target} edit={edit} assets={media.data?.assets ?? []} isImage={isImage} busy={busy} use={(body) => change(target.id, { action: 'swap', ...body }, () => setSwapping(null))} />}
        </Dialog>
      )}
    </div>
  );
}

function SwapChoices({ stageKey, item, edit, assets, isImage, busy, use }: {
  stageKey: Key; item: StageItem; edit: ItemEditing; assets: Asset[]; isImage: (id: string) => boolean; busy: boolean; use: (body: object) => void;
}) {
  const earlier = [...(item.alternates ?? [])].reverse();
  const known = new Set([item.assetId, ...earlier.map((a) => a.assetId)]);
  const roles = { broll: ['broll', 'graphic', 'other'], music: ['music', 'other'], sound: ['sfx', 'other'] }[stageKey];
  const own = assets.filter((a) => a.status === 'ready' && !known.has(a.id) && roles.includes(a.role) && (stageKey === 'broll' ? a.kind === 'video' || a.kind === 'image' : a.kind === 'audio'));
  const choice = (id: string, name: string, note: string) => (
    <li key={id} className="border border-line rounded-[var(--radius-sm)] overflow-hidden bg-canvas flex flex-col">
      <Preview stageKey={stageKey} assetId={id} image={isImage(id)} label={name} />
      <div className="p-2 flex items-center gap-2 text-[12px]">
        <span className="flex-1 min-w-0"><span className="block truncate" title={name}>{name}</span>{note && <span className="block truncate text-faint">{note}</span>}</span>
        <Button size="sm" disabled={busy} aria-label={`Use ${name}`} onClick={() => use({ assetId: id })}>Use</Button>
      </div>
    </li>
  );
  const list = stageKey === 'broll' ? 'grid grid-cols-2 gap-2' : 'flex flex-col gap-2';
  return (
    <div className="flex flex-col gap-4 max-h-[60vh] overflow-y-auto">
      {stageKey === 'sound' && (
        <Choices title="Another effect">
          <div className="flex flex-wrap gap-1.5">{SFX_KINDS.filter((k) => k !== item.kind).map((k) => <Button key={k} size="sm" className="capitalize" disabled={busy} onClick={() => use({ effect: k })}>{k}</Button>)}</div>
        </Choices>
      )}
      {earlier.length > 0 && <Choices title="Earlier choices"><ul className={list}>{earlier.map((a) => choice(a.assetId, nameOf(a, 'Earlier choice'), credit(a)))}</ul></Choices>}
      {own.length > 0 && <Choices title="Files in this project"><ul className={list}>{own.map((a) => choice(a.id, a.name, fmtDur(a.metadata.duration)))}</ul></Choices>}
      {stageKey === 'broll' && edit.stock.footage && <StockChoices pid={edit.pid} kinds={['video', 'image']} start={typeof item.query === 'string' ? item.query : ''} busy={busy} use={use} />}
      {stageKey === 'music' && edit.stock.music && <StockChoices pid={edit.pid} kinds={['music']} start="" busy={busy} use={use} />}
      <p className="text-faint text-[12px]">To use a file that is not here, add it under Media first.</p>
    </div>
  );
}

const Choices = ({ title, children }: { title: string; children: React.ReactNode }) => (
  <section className="flex flex-col gap-1.5"><h3 className="text-[11px] font-medium uppercase tracking-wide text-faint">{title}</h3>{children}</section>
);

function StockChoices({ pid, kinds, start, busy, use }: { pid: string; kinds: ('video' | 'image' | 'music')[]; start: string; busy: boolean; use: (body: object) => void }) {
  const [kind, setKind] = useState(kinds[0]!);
  const [q, setQ] = useState(start);
  const search = useMutation({
    mutationFn: () => api.get<{ results: StockResult[]; errors: { provider: string; message: string }[] }>(`/api/productions/${pid}/stock?q=${encodeURIComponent(q.trim())}&kind=${kind}&limit=8`),
    onError: (e) => toast('error', (e as Error).message),
  });
  const preview = (ref: string, what: 'thumb' | 'media') => `/api/productions/${pid}/stock/preview?ref=${encodeURIComponent(ref)}&what=${what}`;
  return (
    <Choices title="Licensed stock">
      <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); if (q.trim()) search.mutate(); }}>
        {kinds.length > 1 && (
          <Select aria-label="Kind" value={kind} onChange={(e) => { setKind(e.target.value as 'video'); search.reset(); }} className="w-24">
            <option value="video">Clips</option><option value="image">Photos</option>
          </Select>
        )}
        <Input aria-label="Search licensed stock" value={q} onChange={(e) => setQ(e.target.value)} maxLength={200} placeholder="Search licensed stock" />
        <Button type="submit" busy={search.isPending} disabled={!q.trim()}>Search</Button>
      </form>
      {search.data?.errors.map((e) => <p key={e.provider} className="text-bad text-[12px]">{e.provider}: {e.message}</p>)}
      {search.data && !search.data.results.length && <p className="text-dim text-[12px]">No results.</p>}
      <ul className={kind === 'music' ? 'flex flex-col gap-2' : 'grid grid-cols-2 gap-2'}>
        {search.data?.results.map((c) => {
          const name = c.title ?? c.author ?? c.provider;
          return (
            <li key={c.ref} className="border border-line rounded-[var(--radius-sm)] overflow-hidden bg-canvas flex flex-col">
              {kind === 'music' ? c.hasPreview && <audio controls preload="none" src={preview(c.ref, 'media')} aria-label={name} className="w-full h-8" />
                : <img src={preview(c.ref, 'thumb')} alt={name} className="w-full aspect-video object-cover" loading="lazy" />}
              <div className="p-2 flex items-center gap-2 text-[12px]">
                <span className="flex-1 min-w-0"><span className="block truncate" title={name}>{name}</span><span className="block truncate text-faint" title={c.license}>{[c.durationSec && fmtDur(c.durationSec), c.license].filter(Boolean).join(' · ')}</span></span>
                <Button size="sm" disabled={busy} aria-label={`Use ${name}`} onClick={() => use({ ref: c.ref })}>Use</Button>
              </div>
            </li>
          );
        })}
      </ul>
    </Choices>
  );
}
