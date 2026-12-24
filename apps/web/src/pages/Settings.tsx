import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { CheckCircle2, KeyRound, ShieldCheck, XCircle } from 'lucide-react';
import { api, type ProviderStatus } from '../api';
import { useMe } from '../App';
import { linkButton, MISSING, useClaudeState, useMyClaude, type MyClaude } from '../components/Claude';
import { copyText, useLeaveWarning } from '../hooks';
import { toast } from '../store';
import { ask, Badge, Button, cx, ErrorNote, Field, Input, Panel, Select, Spinner } from '../ui';
import { TopBar } from './Dashboard';

type Source = 'app' | 'environment' | 'default';
interface SettingsView {
  settings: Record<'brandName' | 'maxUploadMb' | 'maxFilesPerUpload' | 'maxAssetsPerProject' | 'anthropicModel' | 'whisperPython' | 'whisperModel' | 'cloudRenderRepo', { value: string | number; source: Source }>;
  secrets: Record<'openaiApiKey' | 'anthropicApiKey', { set: boolean; hint: string | null; source: Source }>;
  providers: ProviderStatus;
}
interface SystemInfo { ffmpeg: string; ffprobe: string; node: string; platform: string; database: string; storage: string; worker: string; diskFreeGb: number | null; jobs: { queued: number; running: number; failedLast24h: number }; encryptionKey: string }

const SOURCE_LABEL: Record<Source, string> = { app: 'Set here', environment: 'From environment variable', default: 'Default' };
const PROVIDER_LABEL: Record<'transcription' | 'vision' | 'tts', string> = { transcription: 'Transcription', vision: 'Shot descriptions', tts: 'Narration (voiceover)' };

function SourceTag({ source }: { source: Source }) {
  return <span className="text-[11px] text-faint">{SOURCE_LABEL[source]}</span>;
}

function TestResult({ r }: { r: { ok: boolean; message: string } | null }) {
  if (!r) return null;
  return (
    <span className={cx('inline-flex items-center gap-1.5 text-[12px]', r.ok ? 'text-ok' : 'text-bad')} role="status">
      {r.ok ? <CheckCircle2 size={14} /> : <XCircle size={14} />}{r.message}
    </span>
  );
}

/** One API key: masked current value, replace, test, remove. The full key never comes back from the server. */
function KeyField({ label, name, provider, view, onSave, help }: {
  label: string; name: 'openaiApiKey' | 'anthropicApiKey'; provider: 'openai' | 'anthropic'; view: SettingsView; help: React.ReactNode;
  onSave: (secrets: Record<string, string | null>) => Promise<void>;
}) {
  const cur = view.secrets[name];
  const [value, setValue] = useState('');
  const [test, setTest] = useState<{ ok: boolean; message: string } | null>(null);
  const [busy, setBusy] = useState<'save' | 'test' | 'remove' | null>(null);
  const runTest = async () => {
    setBusy('test');
    try { setTest(await api.post('/api/settings/test', { provider, ...(value ? { apiKey: value } : {}) })); } catch (e) { setTest({ ok: false, message: (e as Error).message }); } finally { setBusy(null); }
  };
  return (
    <div className="flex flex-col gap-2">
      <div className="flex items-center gap-2">
        <span className="font-medium">{label}</span>
        {cur.set ? <Badge tone="ok"><KeyRound size={11} />Key {cur.hint}</Badge> : <Badge tone="warn">Not set</Badge>}
        {cur.set && <SourceTag source={cur.source} />}
      </div>
      <p className="text-[12px] text-dim">{help}</p>
      <div className="flex flex-wrap items-center gap-2">
        <Input type="password" autoComplete="off" spellCheck={false} placeholder={cur.set ? 'Paste a new key to replace it' : 'Paste API key'} value={value}
          onChange={(e) => { setValue(e.target.value); setTest(null); }} className="flex-1 min-w-60 tc" aria-label={`${label} API key`} />
        <Button onClick={() => void runTest()} busy={busy === 'test'} disabled={!value && !cur.set}>Test</Button>
        <Button variant="primary" busy={busy === 'save'} disabled={value.trim().length < 10}
          onClick={async () => { setBusy('save'); try { await onSave({ [name]: value.trim() }); setValue(''); } catch { /* onSave said why */ } finally { setBusy(null); } }}>Save key</Button>
        {cur.source === 'app' && <Button variant="ghost" busy={busy === 'remove'} onClick={async () => {
          if (!(await ask({ title: `Remove the ${label} key?`, body: `Everyone who uses this EDIT2 loses what the key is for. ${label} does not show a key twice, so keep a copy if you may need it again.`, action: 'Remove key', keep: 'Keep it', danger: true }))) return;
          setBusy('remove');
          try { await onSave({ [name]: null }); } catch { /* onSave said why */ } finally { setBusy(null); }
        }}>Remove</Button>}
      </div>
      <TestResult r={test} />
    </div>
  );
}

const HERE_ONLY = 'Signing in with a Claude account works only on the computer EDIT2 runs on for now. Use an API key here.';

/** Each person's own Claude, which does their editing: a Claude account they sign in to on Anthropic's page, or an API key. */
function YourClaude() {
  const qc = useQueryClient();
  const q = useMyClaude();
  const missing = useClaudeState() === 'missing';
  const [key, setKey] = useState('');
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [busy, setBusy] = useState<'key' | 'sign-in' | 'check' | 'remove' | null>(null);
  const signedIn = q.data?.signingIn;
  useEffect(() => { if (signedIn === false) void qc.invalidateQueries({ queryKey: ['providers'] }); }, [signedIn, qc]);
  const act = async (what: NonNullable<typeof busy>, run: () => Promise<MyClaude | void>) => {
    setBusy(what);
    setResult(null);
    try {
      const v = await run();
      if (v) qc.setQueryData(['my-claude'], v);
      void qc.invalidateQueries({ queryKey: ['providers'] });
    } catch (e) { setResult({ ok: false, message: (e as Error).message }); } finally { setBusy(null); }
  };
  if (q.isLoading) return <Spinner label="Loading your Claude" />;
  // A failed poll keeps the card: only having nothing to show replaces it.
  if (!q.data) return <ErrorNote error={q.error} />;
  const c = q.data;
  const badge = c.kind === 'key' ? <Badge tone="ok"><KeyRound size={11} />API key {c.hint}</Badge>
    : c.kind === 'account' ? <Badge tone="ok">Claude account</Badge>
      : c.usesComputer ? <Badge tone="info">This computer's Claude</Badge> : <Badge tone="warn">Not connected</Badge>;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center gap-2"><span className="text-dim">Your edits run on</span>{badge}</div>
      <ErrorNote error={q.error} />
      {missing && <p className="text-warn text-[12px]">{MISSING} Nothing here can work before that.</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        <div className="rounded-[var(--radius-sm)] border border-line px-3 py-3 flex flex-col gap-2">
          <span className="font-medium">Claude account</span>
          <p className="text-[12px] text-dim">Uses your Pro, Max, Ultra or Team plan. You sign in on Anthropic's own page.</p>
          <div><Button busy={busy === 'sign-in'} disabled={!c.canSignInHere || c.signingIn}
            onClick={() => void act('sign-in', () => api.post<MyClaude>('/api/me/claude/sign-in'))}>Sign in with Claude</Button></div>
          {c.signingIn ? <p className="text-[12px] text-info" role="status">Finish signing in in the browser window that opened.</p>
            : <ErrorNote error={c.signInProblem} />}
          {!c.canSignInHere && <p className="text-[12px] text-faint">{HERE_ONLY}</p>}
        </div>
        <div className="rounded-[var(--radius-sm)] border border-line px-3 py-3 flex flex-col gap-2">
          <span className="font-medium">API key</span>
          <p className="text-[12px] text-dim">Billed to your Claude Console account.</p>
          <div className="flex flex-wrap items-center gap-2">
            <Input type="password" autoComplete="off" spellCheck={false} placeholder={c.kind === 'key' ? 'Paste a new key to replace it' : 'Paste API key'} value={key}
              onChange={(e) => { setKey(e.target.value); setResult(null); }} className="flex-1 min-w-48 tc" aria-label="Claude API key" />
            <Button variant="primary" busy={busy === 'key'} disabled={key.trim().length < 8}
              onClick={() => void act('key', async () => { const v = await api.put<MyClaude>('/api/me/claude/key', { apiKey: key.trim() }); setKey(''); return v; })}>Save key</Button>
          </div>
        </div>
      </div>
      {(c.kind || c.usesComputer) && (
        <div className="flex flex-wrap items-center gap-2">
          <Button busy={busy === 'check'} onClick={() => void act('check', async () => {
            const s = await api.post<{ available: boolean; authenticated: boolean; reason: string }>('/api/me/claude/check');
            setResult({ ok: s.available && s.authenticated, message: s.reason });
          })}>Check</Button>
          {!missing && <Link to="/ai/new" className={linkButton()}>Make a film</Link>}
          {c.kind && <Button variant="ghost" busy={busy === 'remove'} onClick={async () => {
            if (await ask({ title: c.kind === 'account' ? 'Sign your Claude account out?' : 'Remove your API key?', body: 'Films cannot be made or changed with your Claude until you connect it again.', action: c.kind === 'account' ? 'Sign out of Claude' : 'Remove key', keep: 'Keep it', danger: true })) void act('remove', () => api.del<MyClaude>('/api/me/claude'));
          }}>Remove</Button>}
        </div>
      )}
      <TestResult r={result} />
    </div>
  );
}

interface CloudTask { connected: boolean; hint: string | null; setup: { repo: string; host: string; prompt: string } | null; reason: string }


/** A task on the person's own claude.ai account that renders their films, so this computer does not have to. */
function CloudTaskCard() {
  const qc = useQueryClient();
  const q = useQuery({ queryKey: ['cloud-task'], queryFn: () => api.get<CloudTask>('/api/me/cloud-task') });
  const [url, setUrl] = useState('');
  const [token, setToken] = useState('');
  const [result, setResult] = useState<{ ok: boolean; message: string } | null>(null);
  const [busy, setBusy] = useState<'connect' | 'remove' | null>(null);
  const act = async (what: NonNullable<typeof busy>, run: () => Promise<CloudTask>) => {
    setBusy(what);
    setResult(null);
    try {
      qc.setQueryData(['cloud-task'], await run());
      void qc.invalidateQueries({ queryKey: ['cloud-render'] });
    } catch (e) { setResult({ ok: false, message: (e as Error).message }); } finally { setBusy(null); }
  };
  if (q.isLoading) return <Spinner label="Loading cloud rendering" />;
  if (!q.data) return <ErrorNote error={q.error} />;
  const { connected, hint, setup, reason } = q.data;
  const steps = setup && (
    <div className="flex flex-col gap-3">
      <ol className="list-decimal pl-5 flex flex-col gap-3 text-[12px] text-dim">
        <li>
          Open <a className="text-accent underline" href="https://claude.ai/code/routines" target="_blank" rel="noreferrer">claude.ai/code/routines</a> and make a new task. Paste this prompt.
          <pre className="tc mt-1.5 mb-1.5 whitespace-pre-wrap [overflow-wrap:anywhere] rounded-[var(--radius-sm)] border border-line bg-canvas px-2.5 py-2 text-fg">{setup.prompt}</pre>
          <Button size="sm" aria-label="Copy prompt" onClick={() => void copyText(setup.prompt, 'Prompt')}>Copy</Button>
        </li>
        <li>Choose the repository <code className="tc text-fg break-all">{setup.repo}</code>.</li>
        <li>
          In the task's environment, keep network access on Limited and add this address under Allowed domains.
          <div className="mt-1.5 flex flex-wrap items-center gap-2">
            <code className="tc min-w-0 break-all text-fg">{setup.host}</code>
            <Button size="sm" aria-label="Copy address" onClick={() => void copyText(setup.host, 'Address')}>Copy</Button>
          </div>
        </li>
        <li>Add an API trigger, make a token, and paste the address and the token here.</li>
      </ol>
      <form className="grid gap-3 sm:grid-cols-2" onSubmit={(e) => {
        e.preventDefault();
        void act('connect', async () => { const v = await api.put<CloudTask>('/api/me/cloud-task', { url: url.trim(), token: token.trim() }); setUrl(''); setToken(''); return v; });
      }}>
        <Field label="Task API address"><Input type="url" required autoComplete="off" spellCheck={false} value={url} onChange={(e) => { setUrl(e.target.value); setResult(null); }} className="tc" /></Field>
        <Field label="Task token"><Input type="password" required autoComplete="off" spellCheck={false} value={token} onChange={(e) => { setToken(e.target.value); setResult(null); }} className="tc" /></Field>
        <div className="sm:col-span-2"><Button type="submit" variant="primary" busy={busy === 'connect'}>Connect task</Button></div>
      </form>
      <p className="text-[12px] text-faint">Each render counts toward your Claude plan. Delete the token on claude.ai at any time to stop this.</p>
    </div>
  );
  return (
    <div className="flex flex-col gap-3">
      <h3 className="font-medium">Render on your Claude</h3>
      {connected && (
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone="ok">Task connected</Badge><span className="text-[12px] text-dim">Token {hint}</span>
          <Button variant="ghost" busy={busy === 'remove'} onClick={async () => {
            if (await ask({ title: 'Disconnect your claude.ai task?', body: 'Your films are made on this computer again. The task stays on claude.ai until you delete it there.', action: 'Disconnect', keep: 'Keep it', danger: true })) void act('remove', () => api.del<CloudTask>('/api/me/cloud-task'));
          }}>Disconnect task</Button>
        </div>
      )}
      {!setup && <p className="text-[12px] text-dim">{reason}</p>}
      {connected && steps ? <details><summary className="cursor-pointer text-[12px] text-dim">Setup steps</summary><div className="mt-3">{steps}</div></details> : steps}
      <TestResult r={result} />
    </div>
  );
}

export function SettingsPage() {
  const me = useMe();
  const qc = useQueryClient();
  const admin = !!me.data?.isAdmin;
  const view = useQuery({ queryKey: ['settings'], queryFn: () => api.get<SettingsView>('/api/settings'), enabled: admin });
  const sys = useQuery({ queryKey: ['system'], queryFn: () => api.get<SystemInfo>('/api/system'), enabled: admin });
  // Only what the person typed; every other field shows what is stored. Saving one part leaves the others as typed.
  type Key = keyof SettingsView['settings'];
  const [typed, setTyped] = useState<Partial<Record<Key, string>>>({});
  const stored = (k: Key) => String(view.data?.settings[k].value ?? '');
  const val = (k: Key) => typed[k] ?? stored(k);
  const set = (k: Key) => (e: { target: { value: string } }) => { const { value } = e.target; setTyped((t) => ({ ...t, [k]: value })); };
  useLeaveWarning((Object.keys(typed) as Key[]).some((k) => typed[k] !== stored(k)));
  const [wTest, setWTest] = useState<{ ok: boolean; message: string } | null>(null);
  const [wBusy, setWBusy] = useState(false);

  const save = async (body: { settings?: Record<string, unknown>; secrets?: Record<string, string | null> }, ok = 'Settings saved') => {
    try {
      const v = await api.put<SettingsView>('/api/settings', body);
      qc.setQueryData(['settings'], v);
      setTyped((t) => Object.fromEntries(Object.entries(t).filter(([k]) => !(k in (body.settings ?? {})))) as typeof t);
      void qc.invalidateQueries({ queryKey: ['providers'] });
      void qc.invalidateQueries({ queryKey: ['me'] });
      toast('ok', ok);
    } catch (e) {
      toast('error', (e as Error).message);
      throw e;
    }
  };

  const saveWhisper = async () => {
    setWBusy(true);
    setWTest(null);
    try {
      await save({ settings: { whisperPython: val('whisperPython').trim() || null, whisperModel: val('whisperModel') } });
      setWTest(await api.post('/api/settings/test', { provider: 'whisper' }));
    } catch (e) { setWTest({ ok: false, message: (e as Error).message }); } finally { setWBusy(false); }
  };
  const reset = async () => {
    if (await ask({
      title: 'Reset the general settings?', action: 'Reset to defaults', keep: 'Keep my settings', danger: true,
      body: 'The product name, the file size limit, both file count limits and the cloud render repository go back to their defaults. API keys and Whisper settings stay.',
    })) void save({ settings: { brandName: null, maxUploadMb: null, maxFilesPerUpload: null, maxAssetsPerProject: null, cloudRenderRepo: null } }, 'Reset to defaults').catch(() => {});
  };

  // ---- account (everyone) ----
  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });
  const [pwError, setPwError] = useState<unknown>(null);
  const changePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    setPwError(null);
    if (pw.next !== pw.confirm) return setPwError(new Error('The new passwords do not match'));
    try {
      await api.post('/api/auth/password', { current: pw.current, next: pw.next });
      setPw({ current: '', next: '', confirm: '' });
      toast('ok', 'Password changed. Other devices were signed out.');
    } catch (err) { setPwError(err); }
  };

  const v = view.data;
  return (
    <div className="h-full flex flex-col">
      <TopBar />
      <main className="flex-1 overflow-auto">
        <div className="max-w-4xl mx-auto px-4 sm:px-6 py-6 flex flex-col gap-4">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">Settings</h1>
            <p className="text-dim">{admin ? 'Changes apply immediately, without a restart. API keys are stored encrypted and are never shown again in full.' : 'Your account. Instance settings are managed by your administrator.'}</p>
          </div>

          <Panel title="Your Claude">
            <div className="flex flex-col gap-4">
              <YourClaude />
              <div className="border-t border-line pt-4"><CloudTaskCard /></div>
            </div>
          </Panel>

          {admin && (view.isLoading ? <Spinner label="Loading settings" /> : view.isError && !v ? <ErrorNote error={view.error} onRetry={() => void view.refetch()} /> : v && (
            <>
              <Panel title="AI providers">
                <div className="flex flex-col gap-6">
                  <div className="grid gap-2 sm:grid-cols-2">
                    {(['transcription', 'vision', 'tts'] as const).map((k) => (
                      <div key={k} className="rounded-[var(--radius-sm)] border border-line px-3 py-2">
                        <div className="flex items-center gap-2"><span className="font-medium">{PROVIDER_LABEL[k]}</span>
                          {v.providers[k].available ? <Badge tone="ok">Active · {v.providers[k].name}</Badge> : <Badge tone="warn">Off</Badge>}</div>
                        <p className="text-[12px] text-dim mt-1">{v.providers[k].reason}</p>
                      </div>
                    ))}
                  </div>
                  <KeyField label="OpenAI" name="openaiApiKey" provider="openai" view={v} onSave={(secrets) => save({ secrets }, secrets.openaiApiKey ? 'OpenAI key saved' : 'OpenAI key removed')}
                    help="Used for speech-to-text (Whisper API) with word timestamps. Audio is sent to OpenAI when you press Transcribe." />
                  <div className="flex flex-col gap-3">
                    <KeyField label="Anthropic" name="anthropicApiKey" provider="anthropic" view={v} onSave={(secrets) => save({ secrets }, secrets.anthropicApiKey ? 'Anthropic key saved' : 'Anthropic key removed')}
                      help="Used to describe shots from a few still frames per clip, which improves B-roll matching and footage search." />
                    <div className="flex flex-wrap items-end gap-2">
                      <Field label="Vision model" hint={<SourceTag source={v.settings.anthropicModel.source} />} className="w-64"><Input value={val('anthropicModel')} onChange={set('anthropicModel')} className="tc" /></Field>
                      <Button className="mb-5" disabled={val('anthropicModel') === stored('anthropicModel')} onClick={() => void save({ settings: { anthropicModel: val('anthropicModel') } }).catch(() => {})}>Save model</Button>
                    </div>
                  </div>
                  <div className="flex flex-col gap-2">
                    <div className="flex items-center gap-2"><span className="font-medium">Local Whisper (offline transcription)</span><SourceTag source={v.settings.whisperPython.source} /></div>
                    <p className="text-[12px] text-dim">Alternative to OpenAI: runs on this server's CPU. Needs a Python with <code className="tc">faster-whisper</code> installed (<code className="tc">pip install faster-whisper</code>). Used only when no OpenAI key is set.</p>
                    <div className="flex flex-wrap items-end gap-2">
                      <Field label="Python executable" className="flex-1 min-w-60"><Input value={val('whisperPython')} placeholder="C:\Python313\python.exe" onChange={(e) => { set('whisperPython')(e); setWTest(null); }} className="tc" /></Field>
                      <Field label="Model (larger = slower)" className="w-44">
                        <Select value={val('whisperModel')} onChange={set('whisperModel')}>{['tiny', 'base', 'small', 'medium', 'large-v3'].map((m) => <option key={m}>{m}</option>)}</Select>
                      </Field>
                      <Button busy={wBusy} onClick={() => void saveWhisper()}>Save & test</Button>
                    </div>
                    <TestResult r={wTest} />
                  </div>
                </div>
              </Panel>

              <Panel title="General">
                <form className="grid gap-4 sm:grid-cols-2" onSubmit={(e) => {
                  e.preventDefault();
                  void save({ settings: { brandName: val('brandName').trim(), maxUploadMb: Number(val('maxUploadMb')), maxFilesPerUpload: Number(val('maxFilesPerUpload')), maxAssetsPerProject: Number(val('maxAssetsPerProject')),
                    // Only when changed: the server asks GitHub about it, which must not stop the other settings from being saved.
                    ...(val('cloudRenderRepo').trim() !== stored('cloudRenderRepo') ? { cloudRenderRepo: val('cloudRenderRepo').trim() || null } : {}) } }).then(() => qc.invalidateQueries({ queryKey: ['cloud-render'] }), () => {});
                }}>
                  <Field label="Product name" hint={<SourceTag source={v.settings.brandName.source} />}><Input maxLength={40} value={val('brandName')} onChange={set('brandName')} /></Field>
                  <Field label="Max file size (MB)" hint={<SourceTag source={v.settings.maxUploadMb.source} />}><Input type="number" min={1} max={102400} value={val('maxUploadMb')} onChange={set('maxUploadMb')} /></Field>
                  <Field label="Max files per upload" hint={<SourceTag source={v.settings.maxFilesPerUpload.source} />}><Input type="number" min={1} max={200} value={val('maxFilesPerUpload')} onChange={set('maxFilesPerUpload')} /></Field>
                  <Field label="Max files per project" hint={<SourceTag source={v.settings.maxAssetsPerProject.source} />}><Input type="number" min={1} max={10000} value={val('maxAssetsPerProject')} onChange={set('maxAssetsPerProject')} /></Field>
                  <Field className="sm:col-span-2" label="Cloud render repository" hint={<>A private GitHub repository, as owner/name. Prepare it once on this computer with <code>npm run cloud:setup -- owner/name</code>. Videos go there only when someone chooses the cloud for a render. <SourceTag source={v.settings.cloudRenderRepo.source} /></>}>
                    <Input maxLength={140} placeholder="owner/edit2-renders" value={val('cloudRenderRepo')} onChange={set('cloudRenderRepo')} /></Field>
                  <div className="sm:col-span-2 flex gap-2">
                    <Button type="submit" variant="primary">Save</Button>
                    <Button type="button" variant="ghost" onClick={() => void reset()}>Reset to defaults</Button>
                  </div>
                </form>
              </Panel>

              <Panel title="System">
                {sys.isLoading ? <Spinner label="Checking" /> : !sys.data ? <ErrorNote error={sys.error} onRetry={() => void sys.refetch()} /> : (
                  <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-1.5 text-[12px]">
                    {([
                      ['Media tools', `${sys.data.ffmpeg}`], ['Database', sys.data.database], ['Storage', sys.data.storage], ['Background jobs', `${sys.data.worker} · ${sys.data.jobs.running} running, ${sys.data.jobs.queued} queued, ${sys.data.jobs.failedLast24h} failed in 24 h`],
                      ['Free disk', sys.data.diskFreeGb === null ? '—' : `${sys.data.diskFreeGb} GB`], ['Secret encryption', sys.data.encryptionKey], ['Runtime', `Node ${sys.data.node} · ${sys.data.platform}`],
                    ] as const).map(([k, val]) => <div key={k} className="contents"><dt className="text-faint">{k}</dt><dd className="min-w-0 break-words">{val}</dd></div>)}
                  </dl>
                )}
                <p className="text-[11px] text-faint mt-3">Database, storage and the worker are set by the server's environment (see DEPLOYMENT.md); they can't be changed from here.</p>
              </Panel>
            </>
          ))}

          <Panel title="Your account">
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-dim">Signed in as</span><span className="font-medium">{me.data?.email}</span>
                {admin && <Badge tone="accent"><ShieldCheck size={11} />Administrator</Badge>}
              </div>
              <form onSubmit={changePassword} className="grid gap-3 sm:grid-cols-3 items-end">
                <Field label="Current password"><Input type="password" autoComplete="current-password" required value={pw.current} onChange={(e) => setPw({ ...pw, current: e.target.value })} /></Field>
                <Field label="New password" hint="At least 10 characters"><Input type="password" autoComplete="new-password" required minLength={10} value={pw.next} onChange={(e) => setPw({ ...pw, next: e.target.value })} /></Field>
                <Field label="Repeat new password"><Input type="password" autoComplete="new-password" required value={pw.confirm} onChange={(e) => setPw({ ...pw, confirm: e.target.value })} /></Field>
                <div className="sm:col-span-3 flex flex-wrap gap-2 items-center">
                  <Button type="submit" variant="primary">Change password</Button>
                  <Button type="button" variant="ghost" onClick={() => void api.post<{ signedOut: number }>('/api/auth/logout-others').then((r) => toast('ok', `Signed out ${r.signedOut} other session(s)`)).catch((e) => toast('error', e.message))}>Sign out other devices</Button>
                </div>
              </form>
              <ErrorNote error={pwError} />
            </div>
          </Panel>
        </div>
      </main>
    </div>
  );
}
