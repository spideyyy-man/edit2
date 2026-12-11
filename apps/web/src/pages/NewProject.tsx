import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ProjectSettingsSchema, type ProjectSettings } from '@cutroom/shared';
import { api, type Project } from '../api';
import { Button, ErrorNote, Field, Input, Select, Textarea } from '../ui';
import { TopBar } from './Dashboard';
import { useWorkspaces } from './Team';

export function SettingsForm({ value, onChange }: { value: ProjectSettings; onChange: (v: ProjectSettings) => void }) {
  const set = <K extends keyof ProjectSettings>(k: K, v: ProjectSettings[K]) => onChange({ ...value, [k]: v });
  return (
    <div className="grid gap-4 sm:grid-cols-2">
      <Field label="Creative objective" className="sm:col-span-2"><Input value={value.objective} maxLength={500} placeholder="e.g. Explain our roasting process in under a minute" onChange={(e) => set('objective', e.target.value)} /></Field>
      <Field label="Category">
        <Select value={value.category} onChange={(e) => set('category', e.target.value as ProjectSettings['category'])}>
          {['talking-head', 'tutorial', 'podcast', 'promo', 'vlog', 'interview', 'other'].map((c) => <option key={c} value={c}>{c.replace('-', ' ')}</option>)}
        </Select>
      </Field>
      <Field label="Editing style">
        <Select value={value.style} onChange={(e) => set('style', e.target.value as ProjectSettings['style'])}>
          {['clean', 'energetic', 'cinematic', 'minimal', 'documentary'].map((c) => <option key={c}>{c}</option>)}
        </Select>
      </Field>
      <Field label="Colour grade" hint="Auto follows the editing style.">
        <Select value={value.grade} onChange={(e) => set('grade', e.target.value as ProjectSettings['grade'])}>
          {['auto', 'none', 'warm', 'cool', 'punchy', 'filmic', 'mono'].map((g) => <option key={g}>{g}</option>)}
        </Select>
      </Field>
      <Field label="Aspect ratio">
        <Select value={value.aspect} onChange={(e) => set('aspect', e.target.value as ProjectSettings['aspect'])}>
          <option value="16:9">16:9 landscape</option><option value="9:16">9:16 vertical</option><option value="1:1">1:1 square</option><option value="4:5">4:5 portrait</option>
        </Select>
      </Field>
      <Field label="Target resolution">
        <Select value={value.resolution} onChange={(e) => set('resolution', e.target.value as ProjectSettings['resolution'])}>
          {['720p', '1080p', '1440p', '2160p'].map((r) => <option key={r}>{r}</option>)}
        </Select>
      </Field>
      <Field label="Frame rate">
        <Select value={value.fps} onChange={(e) => set('fps', Number(e.target.value) as ProjectSettings['fps'])}>
          {[24, 25, 30, 50, 60].map((r) => <option key={r} value={r}>{r} fps</option>)}
        </Select>
      </Field>
      <Field label="Target duration" hint="Seconds. 0 = no target.">
        <Input type="number" min={0} max={14400} value={value.targetDurationSec} onChange={(e) => set('targetDurationSec', Math.max(0, Number(e.target.value) || 0))} />
      </Field>
      <Field label="Language" hint="Used for transcription.">
        <Select value={value.language} onChange={(e) => set('language', e.target.value)}>
          {[['en', 'English'], ['es', 'Spanish'], ['fr', 'French'], ['de', 'German'], ['pt', 'Portuguese'], ['it', 'Italian'], ['hi', 'Hindi'], ['ja', 'Japanese']].map(([v, l]) => <option key={v} value={v}>{l}</option>)}
        </Select>
      </Field>
      <Field label="Audience" className="sm:col-span-2" hint="Who is this for, and what do they already know?">
        <Input value={value.audience} maxLength={500} placeholder="e.g. Coffee lovers aged 25–40 who buy specialty beans online" onChange={(e) => set('audience', e.target.value)} />
      </Field>
      <Field label="Creative brief" className="sm:col-span-2" hint="Tone, key messages, must-keep moments.">
        <Textarea rows={5} maxLength={10000} value={value.brief} onChange={(e) => set('brief', e.target.value)} />
      </Field>
      <Field label="Must include" hint="Shots, lines, products or facts that have to appear.">
        <Textarea rows={2} maxLength={1000} value={value.mustInclude} onChange={(e) => set('mustInclude', e.target.value)} />
      </Field>
      <Field label="Avoid" hint="Anything off-brand or off-limits.">
        <Textarea rows={2} maxLength={1000} value={value.avoid} onChange={(e) => set('avoid', e.target.value)} />
      </Field>
      <Field label="Reference video or style notes" className="sm:col-span-2"><Input value={value.reference} maxLength={2000} placeholder="Link or description" onChange={(e) => set('reference', e.target.value)} /></Field>
    </div>
  );
}

export function NewProject() {
  const nav = useNavigate();
  const [name, setName] = useState('');
  const [settings, setSettings] = useState<ProjectSettings>(ProjectSettingsSchema.parse({}));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const writable = (useWorkspaces().data ?? []).filter((w) => w.role !== 'viewer');
  const [workspaceId, setWorkspaceId] = useState('');
  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const p = await api.post<Project>('/api/projects', { name, settings, ...(workspaceId ? { workspaceId } : {}) });
      nav(`/p/${p.id}/import`);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  };
  return (
    <div className="h-full flex flex-col">
      <TopBar />
      <main className="flex-1 overflow-auto">
        <form onSubmit={submit} className="max-w-2xl mx-auto px-4 sm:px-6 py-8 flex flex-col gap-6">
          <div>
            <h1 className="text-xl font-semibold tracking-tight">New project</h1>
            <p className="text-dim">Defaults suit a landscape talking-head video. Everything here can be changed later.</p>
          </div>
          <Field label="Project name"><Input required autoFocus maxLength={120} value={name} onChange={(e) => setName(e.target.value)} placeholder="Untitled edit" /></Field>
          {writable.length > 1 && (
            <Field label="Workspace" hint="Everyone in the workspace can see the project.">
              <Select value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
                {writable.map((w) => <option key={w.id} value={w.own ? '' : w.id}>{w.own ? 'My workspace' : `${w.owner_email}'s workspace`}</option>)}
              </Select>
            </Field>
          )}
          <SettingsForm value={settings} onChange={setSettings} />
          <ErrorNote error={error} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => nav('/')}>Cancel</Button>
            <Button type="submit" variant="primary" busy={busy} disabled={!name.trim()}>Create and import media</Button>
          </div>
        </form>
      </main>
    </div>
  );
}
