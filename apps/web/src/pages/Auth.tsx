import { useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../api';
import { Button, ErrorNote, Field, Input } from '../ui';

export function AuthPage() {
  const qc = useQueryClient();
  // The launcher opens the first run with ?setup=<code>: the first account administers EDIT2 and needs it.
  const [setupCode] = useState(() => new URLSearchParams(window.location.search).get('setup'));
  const [mode, setMode] = useState<'login' | 'register'>(setupCode ? 'register' : 'login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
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
            <h2 className="text-xl font-semibold mt-1">{mode === 'login' ? 'Sign in' : setupCode ? 'Create the administrator account' : 'Create your account'}</h2>
            {mode === 'register' && <p className="text-dim mt-1">Next you connect your Claude, then start your first film.</p>}
          </div>
          <Field label="Email"><Input type="email" autoComplete="email" required value={email} onChange={(e) => setEmail(e.target.value)} /></Field>
          <Field label="Password" hint={mode === 'register' ? 'At least 10 characters.' : undefined}>
            <Input type="password" autoComplete={mode === 'login' ? 'current-password' : 'new-password'} required minLength={mode === 'register' ? 10 : 1} value={password} onChange={(e) => setPassword(e.target.value)} />
          </Field>
          <ErrorNote error={error} />
          <Button variant="primary" type="submit" busy={busy} className="h-9">{mode === 'login' ? 'Sign in' : 'Create account'}</Button>
          <button type="button" className="text-dim hover:text-fg text-[12px]" onClick={() => { setMode(mode === 'login' ? 'register' : 'login'); setError(null); }}>
            {mode === 'login' ? 'No account? Create one' : 'Have an account? Sign in'}
          </button>
        </form>
      </section>
    </main>
  );
}
