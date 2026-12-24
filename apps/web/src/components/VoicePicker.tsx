import { useMutation, useQuery } from '@tanstack/react-query';
import { Volume2 } from 'lucide-react';
import { api } from '../api';
import { toast } from '../store';
import { Button, Field, Select } from '../ui';

/** Picks the narrator from the voices this computer can speak with, and plays a sample. Nothing to show without text-to-speech. */
export function VoicePicker({ value, onChange, disabled, hint }: { value: string; onChange: (voice: string) => void; disabled?: boolean; hint?: string }) {
  const voices = useQuery({ queryKey: ['voices'], queryFn: () => api.get<{ available: boolean; selected: string; voices: string[] }>('/api/media/voices') });
  const listen = useMutation({
    mutationFn: async () => {
      const res = await fetch('/api/media/tts/preview', {
        method: 'POST', credentials: 'same-origin', headers: { 'x-requested-with': 'cutroom', 'content-type': 'application/json' }, body: JSON.stringify(value ? { voice: value } : {}),
      });
      if (!res.ok) throw new Error(((await res.json().catch(() => null)) as { error?: string } | null)?.error ?? 'The sample could not be made.');
      const url = URL.createObjectURL(await res.blob());
      const audio = new Audio(url);
      audio.onended = () => URL.revokeObjectURL(url);
      await audio.play();
    },
    onError: (e) => toast('error', (e as Error).message),
  });
  const v = voices.data;
  if (!v?.available) return null;
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-end gap-2">
      <Field label="Voice" className="flex-1 min-w-0">
        <Select value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} className="w-full">
          <option value="">Default ({v.selected})</option>
          {v.voices.filter((x) => x !== v.selected || x === value).map((x) => <option key={x} value={x}>{x}</option>)}
          {value && !v.voices.includes(value) && <option value={value}>{value} (not on this computer; the default speaks)</option>}
        </Select>
      </Field>
      <Button busy={listen.isPending} disabled={!!value && !v.voices.includes(value)} onClick={() => listen.mutate()}><Volume2 size={14} />Listen</Button>
    </div>
    {hint && <p className="text-[11px] text-faint">{hint}</p>}
    </div>
  );
}
