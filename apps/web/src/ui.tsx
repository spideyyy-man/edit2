import { useEffect, useId, useRef, useState, type ButtonHTMLAttributes, type ReactNode, type InputHTMLAttributes, type SelectHTMLAttributes } from 'react';
import { ChevronDown, ChevronLeft, ChevronRight, Loader2, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { create } from 'zustand';
import { claudeRefusals, fileUrl } from './api';

export const cx = (...c: (string | false | null | undefined)[]) => c.filter(Boolean).join(' ');

type Variant = 'primary' | 'default' | 'ghost' | 'danger';
export function Button({ variant = 'default', busy, className, children, size = 'md', ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; busy?: boolean; size?: 'sm' | 'md' }) {
  return (
    <button
      {...rest}
      disabled={rest.disabled || busy}
      className={cx(
        'btn inline-flex items-center justify-center gap-1.5 rounded-[var(--radius-md)] border font-medium whitespace-nowrap transition-colors duration-100 disabled:opacity-45 disabled:cursor-not-allowed',
        size === 'sm' ? 'h-7 px-2.5 text-[12px]' : 'h-8 px-3',
        variant === 'primary' && 'bg-accent text-accent-fg border-accent hover:brightness-110',
        variant === 'default' && 'bg-raised border-line-strong hover:bg-hover',
        variant === 'ghost' && 'border-transparent text-dim hover:text-fg hover:bg-hover',
        variant === 'danger' && 'bg-transparent border-bad/50 text-bad hover:bg-bad/10',
        className,
      )}
    >
      {busy && <Loader2 size={14} className="animate-spin" aria-hidden />}
      {children}
    </button>
  );
}

export function IconButton({ label, children, active, className, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; active?: boolean }) {
  return (
    <button {...rest} aria-label={label} title={label} aria-pressed={active}
      className={cx('btn-icon inline-grid place-items-center h-7 w-7 rounded-[var(--radius-sm)] text-dim hover:text-fg hover:bg-hover disabled:opacity-40', active && 'text-accent bg-accent/10', className)}>
      {children}
    </button>
  );
}

export function Field({ label, hint, children, className }: { label: string; hint?: ReactNode; children: ReactNode; className?: string }) {
  return (
    <label className={cx('flex flex-col gap-1', className)}>
      <span className="text-[11px] font-medium uppercase tracking-wide text-faint">{label}</span>
      {children}
      {hint && <span className="text-[11px] text-faint">{hint}</span>}
    </label>
  );
}

const inputCls = 'h-8 w-full rounded-[var(--radius-sm)] border border-line-strong bg-canvas px-2 text-fg placeholder:text-faint focus:border-accent focus:outline-none';
export const Input = (p: InputHTMLAttributes<HTMLInputElement>) => <input {...p} className={cx(inputCls, p.className)} />;
export const Select = (p: SelectHTMLAttributes<HTMLSelectElement>) => <select {...p} className={cx(inputCls, 'pr-6', p.className)} />;
export const Textarea = (p: React.TextareaHTMLAttributes<HTMLTextAreaElement>) => <textarea {...p} className={cx(inputCls, 'h-auto py-1.5 min-h-20', p.className)} />;

export function Badge({ tone = 'neutral', children, title }: { tone?: 'neutral' | 'ok' | 'warn' | 'bad' | 'info' | 'accent'; children: ReactNode; title?: string }) {
  const tones = {
    neutral: 'text-dim border-line-strong', ok: 'text-ok border-ok/40', warn: 'text-warn border-warn/40', bad: 'text-bad border-bad/40',
    info: 'text-info border-info/40', accent: 'text-accent border-accent/40',
  };
  return <span title={title} className={cx('inline-flex items-center gap-1 h-5 px-1.5 rounded-[3px] border text-[11px] font-medium whitespace-nowrap', tones[tone])}>{children}</span>;
}

/** Labels where a result came from. Never shows simulated work as AI. */
export function SourceBadge({ source, provider }: { source: string; provider?: string }) {
  if (source === 'real') return <Badge tone="info" title={provider}>{provider && provider !== 'ffmpeg' ? `AI · ${provider}` : 'Measured'}</Badge>;
  if (source === 'manual') return <Badge tone="neutral">Manual</Badge>;
  if (source === 'rule') return <Badge tone="neutral" title={provider}>Rule-based</Badge>;
  return <Badge tone="warn">Unavailable</Badge>;
}

export function Spinner({ label }: { label?: string }) {
  return <span className="inline-flex items-center gap-2 text-dim"><Loader2 size={14} className="animate-spin" aria-hidden />{label}</span>;
}

export function Empty({ icon, title, children, action }: { icon?: ReactNode; title: string; children?: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex flex-col items-center justify-center text-center gap-2 py-14 px-6 border border-dashed border-line rounded-[var(--radius-md)]">
      {icon && <div className="text-faint mb-1">{icon}</div>}
      <div className="font-medium">{title}</div>
      {children && <div className="text-dim max-w-md">{children}</div>}
      {action && <div className="mt-2">{action}</div>}
    </div>
  );
}

export function Panel({ title, actions, children, className, bodyClass }: { title?: ReactNode; actions?: ReactNode; children: ReactNode; className?: string; bodyClass?: string }) {
  return (
    <section className={cx('bg-panel border border-line rounded-[var(--radius-md)] flex flex-col min-h-0', className)}>
      {(title || actions) && (
        <header className="flex items-center justify-between gap-2 min-h-9 px-3 border-b border-line shrink-0">
          <h2 className="text-[12px] font-semibold tracking-wide text-dim uppercase">{title}</h2>
          <div className="flex items-center gap-1">{actions}</div>
        </header>
      )}
      <div className={cx('p-3 min-h-0', bodyClass)}>{children}</div>
    </section>
  );
}

export function Dialog({ open, onClose, title, children, footer }: { open: boolean; onClose: () => void; title: string; children: ReactNode; footer?: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} onClose={onClose} onCancel={onClose} aria-labelledby={titleId}
      className="m-auto w-[min(520px,calc(100vw-32px))] rounded-[var(--radius-md)] border border-line-strong bg-panel text-fg p-0 backdrop:bg-black/60">
      <div className="flex items-center justify-between h-10 px-4 border-b border-line">
        <h2 id={titleId} className="font-semibold">{title}</h2>
        <IconButton label="Close" onClick={onClose}><X size={15} /></IconButton>
      </div>
      <div className="p-4">{children}</div>
      {footer && <div className="flex justify-end gap-2 px-4 py-3 border-t border-line">{footer}</div>}
    </dialog>
  );
}

interface Ask { title: string; body: ReactNode; /** What the button does, in its own words. */ action: string; /** The safe button. */ keep?: string; danger?: boolean }
const useAsk = create<{ now: (Ask & { answer: (yes: boolean) => void }) | null }>(() => ({ now: null }));

/** Asks before something big. Resolves to true only when the action's own button is pressed. */
export const ask = (a: Ask) => new Promise<boolean>((done) => {
  useAsk.getState().now?.answer(false);
  useAsk.setState({ now: { ...a, answer: (yes) => { useAsk.setState({ now: null }); done(yes); } } });
});

/** The one dialog `ask` shows. Focus starts on the safe button; Escape is the same as pressing it. */
export function ConfirmHost() {
  const now = useAsk((s) => s.now);
  const buttons = useRef<HTMLDivElement>(null);
  useEffect(() => { if (now) buttons.current?.querySelector('button')?.focus(); }, [now]); // the first one is the safe one
  return (
    <Dialog open={!!now} onClose={() => now?.answer(false)} title={now?.title ?? ''}
      footer={now && <div ref={buttons} className="contents">
        <Button onClick={() => now.answer(false)}>{now.keep ?? 'Cancel'}</Button>
        <Button variant={now.danger ? 'danger' : 'primary'} onClick={() => now.answer(true)}>{now.action}</Button>
      </div>}>
      <div className="text-dim">{now?.body}</div>
    </Dialog>
  );
}

export interface Step { key: string; title: string; /** Where it stands, e.g. "Needs you". */ note?: string; icon?: ReactNode }

/** Steps on a small screen: the one you are on with its name, the ones beside it, and a list to pick from. */
export function StepPicker({ label, steps, current, onPick }: { label: string; steps: Step[]; current: string | undefined; onPick: (key: string) => void }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLElement>(null);
  const toggle = useRef<HTMLButtonElement>(null);
  const at = steps.findIndex((s) => s.key === current);
  const now = steps[at];
  useEffect(() => {
    if (!open) return;
    const outside = (e: PointerEvent) => { if (!box.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);
  const pick = (key: string) => { setOpen(false); toggle.current?.focus(); onPick(key); };
  return (
    <nav ref={box} aria-label={label} className="lg:hidden relative z-[35] shrink-0 flex items-center gap-1 px-2 py-1 border-b border-line bg-panel"
      onKeyDown={(e) => { if (e.key === 'Escape' && open) { setOpen(false); toggle.current?.focus(); } }}>
      <IconButton label="Previous step" disabled={at < 1} onClick={() => onPick(steps[at - 1]!.key)}><ChevronLeft size={16} /></IconButton>
      <button ref={toggle} type="button" aria-expanded={open} onClick={() => setOpen(!open)}
        className="flex-1 min-w-0 min-h-10 px-2 flex items-center gap-2 rounded-[var(--radius-sm)] text-left hover:bg-hover">
        {now?.icon}
        <span className="text-faint text-[12px] whitespace-nowrap">{at + 1} of {steps.length}</span>
        <span className="font-medium truncate flex-1">{now?.title ?? 'Pick a step'}</span>
        {now?.note && <span className="text-dim text-[12px] whitespace-nowrap">{now.note}</span>}
        <ChevronDown size={14} aria-hidden className={cx('shrink-0 text-dim', open && 'rotate-180')} />
      </button>
      <IconButton label="Next step" disabled={at < 0 || at >= steps.length - 1} onClick={() => onPick(steps[at + 1]!.key)}><ChevronRight size={16} /></IconButton>
      {open && (
        <ol className="absolute left-0 right-0 top-full max-h-[60vh] overflow-y-auto bg-panel border-b border-line-strong shadow-2xl shadow-black/50 py-1">
          {steps.map((s) => (
            <li key={s.key}>
              <button type="button" aria-label={s.note ? `${s.title}, ${s.note}` : s.title} aria-current={s.key === current ? 'step' : undefined} onClick={() => pick(s.key)}
                className={cx('w-full min-h-11 px-4 flex items-center gap-2.5 text-left', s.key === current ? 'bg-raised text-fg' : 'text-dim hover:text-fg hover:bg-hover')}>
                {s.icon}<span className="flex-1 truncate">{s.title}</span>{s.note && <span className="text-[12px] text-faint whitespace-nowrap">{s.note}</span>}
              </button>
            </li>
          ))}
        </ol>
      )}
    </nav>
  );
}

/** A small picture of an image or video. Files made before thumbnails existed show the original. */
export function Thumb({ assetId, alt, className, onMissing }: { assetId: string; alt: string; className?: string; /** Even the original is no picture. */ onMissing?: () => void }) {
  const [variant, setVariant] = useState<'thumb' | 'original'>('thumb');
  return <img src={fileUrl(assetId, variant)} alt={alt} loading="lazy" className={className} onError={() => (variant === 'thumb' ? setVariant('original') : onMissing?.())} />;
}

export function Progress({ value, className, label = 'Progress' }: { value: number; className?: string; label?: string }) {
  return (
    <div className={cx('h-1 w-full bg-line rounded overflow-hidden', className)} role="progressbar" aria-label={label} aria-valuenow={Math.round(value * 100)} aria-valuemin={0} aria-valuemax={100}>
      <div className="h-full bg-accent transition-[width] duration-300" style={{ width: `${Math.round(value * 100)}%` }} />
    </div>
  );
}

/** The server marks work a person stopped as failed, with exactly this message. */
export const CANCELLED = 'Cancelled.';

/** After a message that Claude refused the sign-in: where to fix it. */
export function ClaudeFix({ text }: { text: string }) {
  return claudeRefusals.has(text) ? <Link to="/settings" className="underline underline-offset-2 whitespace-nowrap">Open Your Claude in Settings</Link> : null;
}

export function ErrorNote({ error, onRetry }: { error: unknown; onRetry?: () => void }) {
  if (!error) return null;
  if ((error as Error).message === CANCELLED) return <p className="text-dim text-[12px]">Cancelled.</p>;
  return (
    <div role="alert" className="text-bad text-[12px] border border-bad/30 bg-bad/5 rounded-[var(--radius-sm)] px-2.5 py-1.5 flex flex-wrap items-center gap-2">
      <span className="flex-1 min-w-0 break-words">{(error as Error).message ?? String(error)}</span>
      <ClaudeFix text={(error as Error).message} />
      {onRetry && <Button size="sm" onClick={onRetry}>Try again</Button>}
    </div>
  );
}

/** A page whose data did not arrive: what went wrong, another try, and a way back. */
export function LoadFailed({ error, onRetry, back }: { error: unknown; onRetry: () => void; back: ReactNode }) {
  return <main className="flex-1 w-full max-w-xl mx-auto p-6 flex flex-col items-start gap-3"><h1 className="text-lg font-semibold">This page could not be loaded</h1><div className="w-full"><ErrorNote error={error} onRetry={onRetry} /></div>{back}</main>;
}

export const fmtBytes = (b: number) => (b < 1024 ? `${b} B` : b < 1048576 ? `${(b / 1024).toFixed(0)} KB` : b < 1073741824 ? `${(b / 1048576).toFixed(1)} MB` : `${(b / 1073741824).toFixed(2)} GB`);
export const fmtDur = (s?: number) => {
  if (s === undefined || !Number.isFinite(s)) return '—';
  const m = Math.floor(s / 60);
  return `${m}:${(s % 60).toFixed(1).padStart(4, '0')}`;
};
export const fmtAgo = (iso: string) => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return new Date(iso).toLocaleDateString();
};
