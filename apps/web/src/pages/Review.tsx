import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useParams } from 'react-router-dom';
import { CheckCircle2, MessageSquare } from 'lucide-react';
import { api, ApiError } from '../api';
import { useTitle } from '../hooks';
import { Button, ErrorNote, Field, Input, Spinner, Textarea, fmtDur } from '../ui';

interface ReviewView {
  title: string; client: string | null; brand: string; expiresAt: string;
  film: { duration: number | null; width: number | null; height: number | null };
  decision: { decision: 'approved' | 'changes'; by: string; note: string; at: string } | null;
}

/** The client's page behind a review link: watch the film, then approve it or ask for changes. No account needed. */
export function ReviewPage() {
  const { token = '' } = useParams();
  const qc = useQueryClient();
  const view = useQuery({ queryKey: ['public-review', token], queryFn: () => api.get<ReviewView>(`/api/review/${token}`), retry: false });
  const [name, setName] = useState('');
  const [comment, setComment] = useState('');
  const decide = useMutation({
    mutationFn: (decision: 'approved' | 'changes') => api.post(`/api/review/${token}/decision`, { decision, name: name.trim(), comment: comment.trim() }),
    onSuccess: () => { setComment(''); void qc.invalidateQueries({ queryKey: ['public-review', token] }); },
  });
  useTitle(view.data?.title);
  if (view.isLoading) return <div className="h-full grid place-items-center"><Spinner label="Loading the film" /></div>;
  // Only the server can say a link is no good. No answer, or a broken one, says nothing about the link.
  if (!view.data && !(view.error instanceof ApiError && view.error.status >= 400 && view.error.status < 500 && view.error.status !== 429)) return <main className="h-full grid place-items-center p-6 text-center"><div className="max-w-sm flex flex-col items-center"><h1 className="text-lg font-semibold">The film could not be reached</h1><p className="text-dim mt-2 mb-4 text-[14px]">Your link may be fine. Check your connection, or try again in a few minutes.</p><Button variant="primary" busy={view.isFetching} onClick={() => void view.refetch()}>Try again</Button></div></main>;
  if (!view.data) return <main className="h-full grid place-items-center p-6 text-center"><div className="max-w-sm"><h1 className="text-lg font-semibold">This link does not work</h1><p className="text-dim mt-2 text-[14px]">It may have expired or been withdrawn. Ask the person who sent it for a new one.</p></div></main>;
  const v = view.data;
  const tall = (v.film.height ?? 0) > (v.film.width ?? 1);
  return (
    <main className="min-h-full p-4 sm:p-8">
      <div className="max-w-3xl mx-auto flex flex-col gap-5">
        <header>
          <p className="text-faint text-[12px] uppercase tracking-wide">{v.brand}{v.client ? ` · for ${v.client}` : ''}</p>
          <h1 className="text-2xl font-semibold tracking-tight mt-1">{v.title}</h1>
          <p className="text-dim text-[13px] mt-1">{v.film.duration ? `${fmtDur(v.film.duration)} · ` : ''}Link works until {new Date(v.expiresAt).toLocaleDateString()}</p>
        </header>
        <video controls playsInline preload="metadata" src={`/api/review/${token}/film`}
          className={tall ? 'w-full max-w-sm mx-auto rounded-[var(--radius-md)] bg-black' : 'w-full rounded-[var(--radius-md)] bg-black'} />
        {v.decision && (
          <div className="border border-line rounded-[var(--radius-md)] p-3 text-[14px]" role="status">
            {v.decision.decision === 'approved'
              ? <p><CheckCircle2 size={15} className="inline text-ok mr-1" />Approved by {v.decision.by}.</p>
              : <p><MessageSquare size={15} className="inline text-warn mr-1" />{v.decision.by} asked for changes.</p>}
            {v.decision.note && <p className="text-dim mt-1">“{v.decision.note}”</p>}
            <p className="text-faint text-[12px] mt-1">You can still change your answer below.</p>
          </div>
        )}
        <form className="flex flex-col gap-3" onSubmit={(e) => e.preventDefault()}>
          <Field label="Your name"><Input value={name} maxLength={100} autoComplete="name" onChange={(e) => setName(e.target.value)} /></Field>
          <Field label="Comments" hint="Needed when you ask for changes: say what should change, with times if you can (e.g. 0:12).">
            <Textarea rows={4} maxLength={2000} value={comment} onChange={(e) => setComment(e.target.value)} />
          </Field>
          <ErrorNote error={decide.error} />
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" busy={decide.isPending && decide.variables === 'approved'} disabled={!name.trim()} onClick={() => decide.mutate('approved')}>Approve</Button>
            <Button busy={decide.isPending && decide.variables === 'changes'} disabled={!name.trim() || !comment.trim()} onClick={() => decide.mutate('changes')}>Request changes</Button>
          </div>
          {decide.isSuccess && <p className="text-ok text-[13px]" role="status">Thanks, your answer was sent.</p>}
        </form>
      </div>
    </main>
  );
}
