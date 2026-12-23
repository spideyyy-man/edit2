import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, CheckCircle2, Clapperboard, Plug } from 'lucide-react';
import { Link } from 'react-router-dom';
import { api, type MediaCapability } from '../api';
import { useProviders } from '../hooks';
import { cx } from '../ui';

export interface MyClaude { kind: 'key' | 'account' | null; hint: string | null; usesComputer: boolean; canSignInHere: boolean; signingIn: boolean; signInProblem: string | null }

/** While a sign-in is open in the browser, asks again every 2 seconds until it ends. */
export function useMyClaude() {
  return useQuery({ queryKey: ['my-claude'], queryFn: () => api.get<MyClaude>('/api/me/claude'), refetchInterval: (query) => (query.state.data?.signingIn ? 2000 : false) });
}

/** ok: ready to use. connect: the person has to connect theirs. missing: this computer has no Claude program. null: not known yet. */
export function useClaudeState(): 'ok' | 'connect' | 'missing' | null {
  const c = useProviders().data?.claude;
  if (!c) return null;
  return c.available ? 'ok' : /connect your claude/i.test(c.reason) ? 'connect' : 'missing';
}

export const linkButton = (primary = false) => cx('inline-flex items-center justify-center gap-1.5 h-8 px-3 rounded-[var(--radius-md)] border font-medium whitespace-nowrap',
  primary ? 'bg-accent text-accent-fg border-accent hover:brightness-110' : 'bg-raised border-line-strong hover:bg-hover');

/** How to add a missing tool, on the computer EDIT2 runs on. */
export const ADD_TOOLS = 'start EDIT2 again (START_EDIT2.bat on Windows, sh start.sh on Mac and Linux) or run npm run setup';

export const MISSING = `The Claude program is missing on the computer EDIT2 runs on. To add it, ${ADD_TOOLS} there.`;

/** Says what to do before Claude can work. Nothing when it can. */
export function ClaudeNotice({ className }: { className?: string }) {
  const state = useClaudeState();
  if (state !== 'connect' && state !== 'missing') return null;
  return (
    <div className={cx('flex flex-wrap items-center gap-3 rounded-[var(--radius-md)] border border-warn/40 bg-warn/5 px-3 py-2.5', className)}>
      <AlertTriangle size={16} className="text-warn shrink-0" aria-hidden />
      <p className="flex-1 min-w-52">{state === 'connect' ? 'Connect your Claude first. It plans and makes the film, on your own Claude plan or API key.' : MISSING}</p>
      {state === 'connect' && <Link to="/settings" className={linkButton(true)}><Plug size={14} />Connect your Claude</Link>}
    </div>
  );
}

const ADDS: Partial<Record<MediaCapability['kind'], string>> = {
  stt: 'Speech to text. Without it, recordings get no transcript or captions.',
  tts: 'A narrator voice. Without it, narration stays a written script unless you upload a recording.',
  video: 'The scene renderer. Without it, scenes are still images instead of animation.',
};

/** What this computer cannot do for a film yet, and how to add it. */
export function MissingTools() {
  const claude = useClaudeState();
  const q = useQuery({ queryKey: ['media-capabilities'], queryFn: () => api.get<MediaCapability[]>('/api/media/capabilities'), staleTime: 60_000 });
  // The scene renderer also reads as missing while Claude is not connected, which its own notice says.
  const missing = (q.data ?? []).filter((c) => !c.available && ADDS[c.kind] && (c.kind !== 'video' || claude === 'ok'));
  if (!missing.length) return null;
  return (
    <div className="rounded-[var(--radius-md)] border border-line bg-panel px-3 py-2.5 text-[12px] text-dim">
      <p className="text-fg font-medium">Not on this computer yet</p>
      <ul className="list-disc pl-4 my-1">{missing.map((c) => <li key={c.kind}>{ADDS[c.kind]}</li>)}</ul>
      <p>You can start without {missing.length === 1 ? 'it' : 'them'}. To add what is missing, {ADD_TOOLS} on the computer it runs on.</p>
    </div>
  );
}

/** The steps from a new account to a first film, shown while there is nothing else to show. */
export function FirstFilm() {
  const state = useClaudeState();
  const mine = useMyClaude().data;
  const steps = [
    {
      done: state === 'ok' && !!mine?.kind, title: 'Connect Claude',
      text: state === 'missing' ? MISSING
        : state === 'ok' && mine?.kind ? 'Your Claude is connected.'
          : state === 'ok' ? 'EDIT2 will use the Claude on this computer. Press Check in Settings once to make sure it is signed in.'
            : 'Claude is the film crew. Sign in with your Claude account, or paste an API key.',
      action: state !== 'missing' && !(state === 'ok' && mine?.kind) && (
        <Link to="/settings" className={linkButton(state === 'connect')}><Plug size={14} />{state === 'ok' ? 'Check Claude' : 'Connect your Claude'}</Link>),
    },
    {
      done: false, title: 'Make your first film', text: 'Write an idea, or add footage or a recording. Claude does each step and stops for your approval.',
      action: <Link to="/ai/new" className={linkButton(state === 'ok')}><Clapperboard size={14} />Make a film with Claude</Link>,
    },
  ];
  return (
    <section aria-labelledby="first-film" className="mb-4 rounded-[var(--radius-md)] border border-line bg-panel p-4">
      <h2 id="first-film" className="font-semibold text-[15px]">Start here</h2>
      <ol className="mt-3 flex flex-col gap-3">
        {steps.map((s, i) => (
          <li key={s.title} className="flex flex-wrap items-center gap-x-3 gap-y-2">
            {s.done ? <CheckCircle2 size={22} className="text-ok shrink-0" aria-label="Done" />
              : <span className="grid place-items-center h-[22px] w-[22px] shrink-0 rounded-full border border-line-strong text-[12px]" aria-hidden>{i + 1}</span>}
            <div className="flex-1 min-w-52"><div className="font-medium">{s.title}</div><p className="text-dim">{s.text}</p></div>
            {s.action}
          </li>
        ))}
      </ol>
    </section>
  );
}
