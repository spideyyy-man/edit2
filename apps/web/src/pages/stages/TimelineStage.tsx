import { useAssets, useProjectId, useTimeline } from '../../hooks';
import { Panel, Spinner } from '../../ui';
import { Player, useAssetMap } from '../../components/Player';
import { TimelineEditor } from '../../components/TimelineEditor';
import { Inspector } from '../../components/Inspector';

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
        <Panel title="Program" className="min-w-0">
          <div className="mx-auto" style={{ maxWidth: `calc((44vh - 80px) * ${tl.width / tl.height})` }}><Player tl={tl} assets={map} /></div>
        </Panel>
        <Panel title="Inspector" bodyClass="overflow-auto max-h-[44vh]"><Inspector tl={tl} assets={map} /></Panel>
      </div>
      <TimelineEditor tl={tl} assets={map} className="flex-1 min-h-[260px]" />
    </div>
  );
}
