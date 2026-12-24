import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { isSaved, useEditor } from '../store';
import { Button, ErrorNote, Field, Input } from '../ui';

export function AuthPage() {
  const qc = useQueryClient();
  // The launcher opens the first run with ?setup=<code>: the first account administers EDIT2 and needs it.
  const [setupCode] = useState(() => new URLSearchParams(window.location.search).get('setup'));
  const [mode, setMode] = useState<'login' | 'register' | 'reset'>(setupCode ? 'register' : 'login');
  const [code, setCode] = useState('');
  const [changed, setChanged] = useState(false);
  const waiting = useEditor((s) => !isSaved(s.saveState));
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      if (mode === 'reset') {
        await api.post('/api/auth/reset', { email, code: code.trim(), password });
        setCode(''); setPassword(''); setChanged(true); setMode('login');
        return;
      }
      await api.post(`/api/auth/${mode}`, { email, password, ...(mode === 'register' && setupCode ? { setupCode } : {}) });
      if (setupCode) window.history.replaceState(null, '', window.location.pathname);
      await qc.invalidateQueries({ queryKey: ['me'] });
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  };
  return (
    <main className="min-h-full grid lg:grid-cols-[1fr_440px]">
      <section className="hidden lg:flex flex-col justify-end p-12 border-r border-line bg-panel">
        <div className="max-w-lg">
          <div className="flex gap-1 mb-8" aria-hidden>
            {['t-video', 't-broll', 't-graphics', 't-caption', 't-dialogue', 't-music'].map((c, i) => (
              <div key={c} className="h-2 rounded-sm" style={{ width: [64, 28, 44, 90, 52, 36][i], background: `var(--color-${c})` }} />
            ))}
          </div>
          <h1 className="text-3xl font-semibold tracking-tight leading-tight">From an idea or raw footage to a finished film, with every decision in your hands.</h1>
          <p className="text-dim mt-3 text-[14px]">Claude plans, edits, captions and mixes, and stops for your approval. You can also cut clips from a long video, or edit the timeline yourself.</p>
        </div>
      </section>
      <section className="flex items-center justify-center p-6">
        <form onSubmit={submit} className="w-full max-w-sm flex flex-col gap-4">
          <div>
            <div className="text-accent font-semibold tracking-wide text-[12px] uppercase">EDIT2</div>
            <h2 className="text-xl font-semibold mt-1">{mode === 'login' ? 'Sign in' : mode === 'reset' ? 'Choose a new password' : setupCode ? 'Create the administrator account' : 'Create your account'}</h2>
            {mode === 'register' && <p className="text-dim mt-1">Next you connect your Claude, then start your first film.</p>}
            {mode === 'login' && changed && <p role="status" className="text-ok mt-1">Your password was changed. Sign in with the new one.</p>}
            {mode === 'login' && waiting && <p role="status" className="text-warn mt-1">You were signed out. Your last timeline edits are still here: sign in and they are saved.</p>}
            {mode === 'reset' && (
              <div className="text-dim mt-1 flex flex-col gap-1.5">
                <p>On the computer that runs EDIT2, open a terminal in the EDIT2 folder and run this with your email. It shows a code to enter here.</p>
                <code className="block bg-canvas border border-line rounded-[var(--radius-sm)] px-2 py-1.5 text-[12px] text-fg break-words">node scripts/launch.mjs reset-password you@example.com</code>
              </div>
            )}
          </div>
          <Field label="Email"><Input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
          {mode === 'reset' && <Field label="Code"><Input autoComplete="one-time-code" required maxLength={200} className="tc" value={code} onChange={(e) => setCode(e.target.value)} /></Field>}
          <Field label={mode === 'reset' ? 'New password' : 'Password'} hint={mode === 'login' ? undefined : 'At least 10 characters.'}>
            <Input type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required minLength={mode === 'login' ? 1 : 10} value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <ErrorNote error={error} />
          <Button variant="primary" type="submit" busy={busy} className="h-9">{mode === 'login' ? 'Sign in' : mode === 'reset' ? 'Set new password' : 'Create account'}</Button>
          <button type="button" className="text-dim hover:text-fg text-[12px] min-h-6" onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setError(null); }}>
            {mode === 'login' ? 'No account? Create one' : mode === 'reset' ? 'Back to sign in' : 'Have an account? Sign in'}
          </button>
          {mode === 'login' && <button type="button" className="text-faint hover:text-fg text-[12px] min-h-6" onClick={() => { setMode('reset'); setPassword(''); setChanged(false); setError(null); }}>Forgot your password?</button>}
        </form>
      </section>
    </main>
  );
}
