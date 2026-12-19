import { useQuery } from '@tanstack/react-query';
import { api } from '../api';

/** "Render in the cloud": ticking it is the person's consent to send this film's media to the private render repository. */
export function CloudChoice({ value, onChange, disabled }: { value: boolean; onChange: (cloud: boolean) => void; disabled?: boolean }) {
  const q = useQuery({ queryKey: ['cloud-render'], queryFn: () => api.get<{ ready: boolean; reason: string }>('/api/cloud-render'), staleTime: 60_000 });
  const off = !!q.data && !q.data.ready;
  return (
    <div className="flex flex-col gap-0.5">
      <label className="flex items-center gap-2 text-[13px]">
        <input type="checkbox" checked={value} disabled={disabled || (!value && !q.data?.ready)} onChange={(e) => onChange(e.target.checked)} className="accent-[var(--color-accent)]" />
        Render in the cloud
      </label>
      <p className={off && value ? 'text-[11px] text-warn' : 'text-[11px] text-faint'}>
        {off ? q.data!.reason : 'Keeps this computer free. The media files this film uses go to your private GitHub repository and are deleted there when the render ends.'}
      </p>
    </div>
  );
}
