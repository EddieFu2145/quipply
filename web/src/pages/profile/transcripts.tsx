import { useRef } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, openBlob } from '../../api';
import { Badge, Button, Card } from '../../components/ui';
import { useToast } from '../../components/toast';
import { timeAgo } from '../../format';

type TranscriptRow = { id: number; originalName: string; isDefault: boolean; createdAt: number; gpa: string };

/**
 * Profile › Education › Transcript (PDF). Stored on this machine like resumes, under its original file name; a form's
 * "transcript" upload gets the default one. Never sent to a model; the GPA is read from the PDF's text by code.
 */
export function TranscriptCard() {
  const qc = useQueryClient();
  const toast = useToast();
  const fileRef = useRef<HTMLInputElement>(null);
  const replacing = useRef<number | null>(null);
  const list = useQuery({ queryKey: ['transcripts'], queryFn: () => api<TranscriptRow[]>('/transcripts') });
  const refresh = () => {
    void qc.invalidateQueries({ queryKey: ['transcripts'] });
    void qc.invalidateQueries({ queryKey: ['application'] });
  };
  const onError = (e: unknown) => toast((e as Error).message, 'error');

  const upload = useMutation({
    mutationFn: ({ file, replace }: { file: File; replace: number | null }) => {
      const form = new FormData();
      form.append('file', file);
      return api<{ id: number; gpa: string; gpaFilled: boolean }>(`/transcripts${replace ? `?replace=${replace}` : ''}`, { form });
    },
    onSuccess: (r, v) => {
      refresh();
      if (r.gpaFilled) void qc.invalidateQueries({ queryKey: ['profile'] });
      toast(`${v.replace ? 'Transcript replaced' : 'Transcript uploaded'}.${r.gpaFilled ? ` Your empty GPA was set to ${r.gpa} from it.` : ''}`, 'success');
    },
    onError,
  });
  const makeDefault = useMutation({ mutationFn: (id: number) => api(`/transcripts/${id}`, { method: 'PATCH', body: { isDefault: true } }), onSuccess: refresh, onError });
  const remove = useMutation({ mutationFn: (id: number) => api(`/transcripts/${id}`, { method: 'DELETE' }), onSuccess: refresh, onError });
  const pick = (replace: number | null) => {
    replacing.current = replace;
    fileRef.current?.click();
  };

  return (
    <Card
      title="Transcript (PDF)"
      description="Uploaded to an application's transcript field, under its original file name. Stays on this machine and is never sent to a model; an empty GPA above is filled from it."
      actions={
        <>
          <input
            ref={fileRef}
            type="file"
            accept="application/pdf"
            className="hidden"
            aria-label="Transcript PDF"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) upload.mutate({ file: f, replace: replacing.current });
              e.target.value = '';
            }}
          />
          <Button size="sm" onClick={() => pick(null)} loading={upload.isPending && !upload.variables?.replace}>
            Upload transcript
          </Button>
        </>
      }
    >
      {list.data?.length ? (
        <ul className="divide-y divide-slate-800">
          {list.data.map((t) => (
            <li key={t.id} className="flex flex-wrap items-center gap-3 py-2.5">
              <button className="min-w-0 truncate py-1 text-left text-sm font-medium text-indigo-200 hover:underline" onClick={() => openBlob(`/transcripts/${t.id}/file`).catch(onError)}>
                {t.originalName}
              </button>
              {t.isDefault ? (
                <Badge color="indigo">default</Badge>
              ) : (
                <Button size="sm" variant="ghost" onClick={() => makeDefault.mutate(t.id)}>
                  Make default
                </Button>
              )}
              {t.gpa && <span className="text-xs text-slate-400">GPA {t.gpa} found</span>}
              <span className="text-xs text-slate-400">{timeAgo(t.createdAt)}</span>
              <div className="ml-auto flex gap-2">
                <Button size="sm" variant="ghost" loading={upload.isPending && upload.variables?.replace === t.id} onClick={() => pick(t.id)}>
                  Replace
                </Button>
                <Button size="sm" variant="danger" onClick={() => confirm(`Remove ${t.originalName}?`) && remove.mutate(t.id)}>
                  Remove
                </Button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-slate-400">{list.isLoading ? 'Loading…' : 'No transcript yet. Forms that ask for one will wait for you until you upload it.'}</p>
      )}
    </Card>
  );
}
