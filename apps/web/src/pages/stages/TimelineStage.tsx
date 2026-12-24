import { useMutation, useQuery } from '@tanstack/react-query';
import { api } from '../../api';
import { useAssets, useProjectId, useTimeline } from '../../hooks';
import { saveFirst, toast, useEditor } from '../../store';
import { ask, Button, Panel, Spinner } from '../../ui';
import { Player, useAssetMap } from '../../components/Player';
import { TimelineEditor } from '../../components/TimelineEditor';
import { Inspector } from '../../components/Inspector';

/** Undoes the hand edits of a produced film in one step. Shown only while the timeline differs from the film EDIT2 made. */
function BackToAutomatic({ projectId }: { projectId: string }) {
  const revision = useEditor((s) => s.revision);
  const film = useQuery({ queryKey: ['automatic-film', projectId, revision], queryFn: () => api.get<{ version: { id: string; current: boolean } | null }>(`/api/projects/${projectId}/automatic-film`) });
  const v = film.data?.version;
  const back = useMutation({
    mutationFn: async () => {
      await saveFirst();
      await api.post(`/api/projects/${projectId}/versions/${v!.id}/restore`);
      await useEditor.getState().load(projectId, true);
    },
    onSuccess: () => toast('ok', 'Back to the automatic film. Your edit is kept under Version history on the Brief page.'),
    onError: (e) => toast('error', (e as Error).message),
  });
  if (!v || v.current) return null;
  return (
    <Button size="sm" busy={back.isPending} onClick={async () => {
      if (await ask({ title: 'Go back to the automatic film?', body: 'The timeline becomes the film as EDIT2 last put it together. Your edit is saved as a version first, so you can return to it.', action: 'Go back', keep: 'Keep my edit' })) back.mutate();
    }}>Back to the automatic film</Button>
  );
}

export default function TimelineStage() {
  const projectId = useProjectId();
  const assets = useAssets(projectId);
  const map = useAssetMap(assets.data?.assets);
  const tl = useTimeline(projectId);
  if (!tl) return <div className="p-6"><Spinner label="Loading timeline" /></div>;
  return (
    <div className="h-full flex flex-col gap-3 p-3 min-h-[640px]">
      <div className="grid gap-3 lg:grid-cols-[minmax(0,1fr)_340px] min-h-0" style={{ flex: '0 0 auto' }}>
        {/* Monitor height is capped so the timeline below stays the dominant surface. */}
        <Panel title="Program" className="min-w-0" actions={<BackToAutomatic projectId={projectId} />}>
          <div className="mx-auto" style={{ maxWidth: `calc((44vh - 80px) * ${tl.width / tl.height})` }}><Player tl={tl} assets={map} /></div>
        </Panel>
        <Panel title="Inspector" bodyClass="overflow-auto max-h-[44vh]"><Inspector tl={tl} assets={map} /></Panel>
      </div>
      <TimelineEditor tl={tl} assets={map} className="flex-1 min-h-[260px]" />
    </div>
  );
}
