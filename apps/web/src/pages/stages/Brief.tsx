import { useMemo, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ProjectSettingsSchema, type ProjectSettings } from '@cutroom/shared';
import { History } from 'lucide-react';
import { api } from '../../api';
import { useLeaveWarning, useProject, useProjectId } from '../../hooks';
import { saveFirst, toast, useEditor } from '../../store';
import { Button, Dialog, Empty, ErrorNote, Field, Input, Panel, Spinner } from '../../ui';
import { fmtAgo } from '../../ui';
import { SettingsForm } from '../NewProject';
import { StageHeader } from '../Workspace';

export function VersionHistory({ projectId }: { projectId: string }) {
  const qc = useQueryClient();
  const versions = useQuery({ queryKey: ['versions', projectId], queryFn: () => api.get<{ id: string; label: string; revision: number; created_at: string }[]>(`/api/projects/${projectId}/versions`) });
  const [label, setLabel] = useState('');
  const [restore, setRestore] = useState<{ id: string; label: string } | null>(null);
  const save = async () => {
    await saveFirst();
    await api.post(`/api/projects/${projectId}/versions`, { label });
    setLabel('');
    toast('ok', 'Version saved');
    void qc.invalidateQueries({ queryKey: ['versions', projectId] });
  };
  const doRestore = async () => {
    await saveFirst();
    await api.post(`/api/projects/${projectId}/versions/${restore!.id}/restore`);
    await useEditor.getState().load(projectId, true);
    setRestore(null);
    toast('ok', `Restored "${restore!.label}". The previous state was saved as a version.`);
    void qc.invalidateQueries({ queryKey: ['versions', projectId] });
  };
  return (
    <Panel title="Version history">
      <form className="flex gap-2 mb-3" onSubmit={(e) => { e.preventDefault(); void save().catch((er) => toast('error', er.message)); }}>
        <Input placeholder="Name this version" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={120} aria-label="Version name" />
        <Button type="submit" disabled={!label.trim()}>Save version</Button>
      </form>
      {!versions.data ? (versions.isError ? <ErrorNote error={versions.error} onRetry={() => void versions.refetch()} /> : <Spinner label="Loading versions" />) : !versions.data.length ? <Empty icon={<History size={22} />} title="No versions yet">Versions are created automatically before rough cuts, caption generation and restores.</Empty> : (
        <ul className="divide-y divide-line max-h-80 overflow-auto">
          {versions.data.map((v) => (
            <li key={v.id} className="flex items-center gap-2 py-2">
              <div className="flex-1 min-w-0"><div className="truncate">{v.label}</div><div className="text-[11px] text-faint">revision {v.revision} · {fmtAgo(v.created_at)}</div></div>
              <Button size="sm" onClick={() => setRestore(v)}>Restore</Button>
            </li>
          ))}
        </ul>
      )}
      <Dialog open={!!restore} onClose={() => setRestore(null)} title="Restore this version?"
        footer={<><Button onClick={() => setRestore(null)}>Cancel</Button><Button variant="primary" onClick={() => void doRestore().catch((e) => toast('error', e.message))}>Restore</Button></>}>
        The timeline will be replaced with “{restore?.label}”. The current timeline is saved as a version first, so this can be undone.
      </Dialog>
    </Panel>
  );
}

export default function Brief() {
  const projectId = useProjectId();
  const project = useProject(projectId);
  const qc = useQueryClient();
  const stored = useMemo(() => project.data && { name: project.data.name, settings: ProjectSettingsSchema.parse(project.data.settings) }, [project.data]);
  // What the person changed; null while the form is untouched, so a refetch refills it only then.
  const [draft, setDraft] = useState<{ name: string; settings: ProjectSettings } | null>(null);
  const [busy, setBusy] = useState(false);
  const form = draft ?? stored;
  const dirty = !!draft && JSON.stringify(draft) !== JSON.stringify(stored);
  useLeaveWarning(dirty);
  if (!form) return <div className="p-6">{project.isError ? <ErrorNote error={project.error} onRetry={() => void project.refetch()} /> : <Spinner label="Loading settings" />}</div>;
  const save = async () => {
    setBusy(true);
    try {
      await saveFirst();
      await api.patch(`/api/projects/${projectId}`, form);
      await useEditor.getState().load(projectId, true); // format changes rescale the timeline server-side
      await qc.invalidateQueries({ queryKey: ['project', projectId] });
      setDraft((now) => (now === draft ? null : now)); // typed on while saving: keep it
      toast('ok', 'Project settings saved');
    } catch (e) {
      toast('error', (e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <StageHeader title="Brief & settings" description="The objective and brief guide editing decisions. Changing frame rate or format rescales the timeline; a version is saved first.">
        {dirty && <><span role="status" className="text-warn text-[12px]">Unsaved changes</span><Button disabled={busy} onClick={() => setDraft(null)}>Discard</Button></>}
        <Button variant="primary" busy={busy} disabled={!form.name.trim()} onClick={() => void save()}>Save settings</Button>
      </StageHeader>
      <div className="px-4 sm:px-6 pb-8 grid gap-4 xl:grid-cols-[1fr_380px]">
        <Panel title="Project">
          <div className="flex flex-col gap-4">
            <Field label="Name"><Input value={form.name} onChange={(e) => setDraft({ ...form, name: e.target.value })} maxLength={120} /></Field>
            <SettingsForm value={form.settings} onChange={(settings) => setDraft({ ...form, settings })} />
          </div>
        </Panel>
        <VersionHistory projectId={projectId} />
      </div>
    </>
  );
}
