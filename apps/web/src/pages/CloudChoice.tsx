import { useQuery } from '@tanstack/react-query';
import { api } from '../api';

/** "Render in the cloud": ticking it is the person's consent to send this film's media where the text below it says. */
export function CloudChoice({ value, onChange, disabled, productionId }: { value: boolean; onChange: (cloud: boolean) => void; disabled?: boolean; /** Its final video renders on its creator's task. */ productionId?: string }) {
  const q = useQuery({ queryKey: ['cloud-render', productionId ?? null], queryFn: () => api.get<{ ready: boolean; via: 'task' | 'github' | null; reason: string }>(productionId ? `/api/productions/${productionId}/cloud-render` : '/api/cloud-render'), staleTime: 60_000 });
  const off = !!q.data && !q.data.ready;
  return (
    <div className="flex flex-col gap-0.5">
      <label className="flex items-center gap-2 text-[13px]">
        <input type="checkbox" checked={value} disabled={disabled || (!value && !q.data?.ready)} onChange={(e) => onChange(e.target.checked)} className="accent-[var(--color-accent)]" />
        Render in the cloud
      </label>
      <p className={off && value ? 'text-[11px] text-warn' : 'text-[11px] text-faint'}>
        {off ? q.data!.reason : q.data?.via === 'task'
          ? `Keeps this computer free. The media files this film uses go to this EDIT2's storage bucket, ${productionId ? "the Claude cloud task of this production's creator" : 'your own Claude cloud task'} renders them, and they are deleted when the render ends.`
          : 'Keeps this computer free. The media files this film uses go to your private GitHub repository and are deleted there when the render ends.'}
      </p>
    </div>
  );
}
