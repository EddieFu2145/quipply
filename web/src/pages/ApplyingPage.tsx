import { useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, openBlob } from '../api';
import { Badge, Button, Card, EmptyState } from '../components/ui';
import { PageTitle } from '../components/PageTitle';
import { useToast } from '../components/toast';
import { timeAgo } from '../format';
import { ACTIVE_RUN_STATES, canRemoveRun, groupRunsByJob, isAppliedRun, type ApplyOverview, type FinishResult, type RunSummary, type RunView, type SubmitMode } from '../../../src/shared/apply';
import { FINISH_TITLE, RUN_COLOR, RUN_LABEL, SubmitConfirm, finishMessage } from './jobs/ApplicationPanel';
import { JobPanel } from './jobs/JobPanel';
import { QueueSection } from './applying/QueueSection';
import { ReadyToFillSection } from './applying/ReadyToFillSection';
import { OpenQuestionsSection } from './applying/OpenQuestionsSection';

const KEY = ['apply-overview'];

/** The run in progress: which job, what step, and how far the fill has got. */
function NowApplying({ run, onOpen }: { run: RunSummary | null; onOpen: (id: number) => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const cancel = useMutation({
    mutationFn: (r: RunSummary) => api(`/jobs/${r.jobId}/application/${r.state === 'taking_over' ? 'takeover/end' : 'run/cancel'}`, { body: {} }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
  });
  const show = useMutation({
    mutationFn: (r: RunSummary) => api(`/jobs/${r.jobId}/application/takeover/show`, { body: {} }),
    onError: (e) => toast((e as Error).message, 'error'),
  });
  if (!run) {
    return (
      <Card title="Now applying">
        <p className="text-sm text-slate-400">
          Nothing is being filled right now. Start one from a job's panel: <strong>Prepare application</strong>, then <strong>Fill in background</strong>.
        </p>
      </Card>
    );
  }
  return (
    <Card
      title="Now applying"
      description={`${run.company} · ${run.title}`}
      actions={
        <>
          {run.state === 'taking_over' && (
            <Button size="sm" variant="primary" loading={show.isPending} onClick={() => show.mutate(run)} title="Bring the form's Chrome window in front">Show window</Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => onOpen(run.jobId)}>Open</Button>
          {run.state !== 'submitting' && (
            <Button size="sm" variant="ghost" loading={cancel.isPending} onClick={() => cancel.mutate(run)}>{run.state === 'taking_over' ? 'Close window' : 'Cancel'}</Button>
          )}
        </>
      }
    >
      <div className="space-y-3">
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
          <Badge color={RUN_COLOR[run.state]}>{RUN_LABEL[run.state]}</Badge>
          <span>{run.counts.filled} filled · {run.counts.failed} failed so far · started {timeAgo(run.startedAt)}</span>
        </div>
        <ol className="applying-steps">
          {run.steps.slice(-8).map((s, i) => (
            <li key={i}>
              <span className="shrink-0 whitespace-nowrap text-slate-500">{new Date(s.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}</span>
              <span className="text-slate-200">{s.message}</span>
            </li>
          ))}
        </ol>
        <p className="text-[11px] text-slate-500">
          {run.state === 'taking_over'
            ? "It's your turn in the Chrome window: finish the outlined fields and click Submit there. The app only watches and records the result."
            : run.state === 'submitting'
              ? 'Checking every answer once more, then pressing Submit once (Settings › Applying). This can’t be cancelled once it starts; a CAPTCHA or an error hands the window to you.'
              : run.mode === 'takeover'
                ? 'Filling in a Chrome window while you watch; it hands over to you when done.'
                : 'Filling in a browser on this computer; it presses Submit only if Settings › Applying allows it.'}{' '}
          This view refreshes while the run is going.
        </p>
      </div>
    </Card>
  );
}

/** Required fields the run left for you (not filled, or planned as needing you). */
function leftForYou(r: RunSummary) {
  return r.fields.filter((f) => f.required && f.status !== 'filled' && (f.status === 'failed' || f.status === 'unverified' || f.planned === 'needs_input'));
}

/** "4 fields left: A, B, C…" — one line, the full list on hover. */
function LeftLine({ r }: { r: RunSummary }) {
  const left = leftForYou(r);
  if (left.length === 0) return null;
  const names = left.map((f) => f.label.replace(/\s*[✱*]\s*$/, '').trim());
  const shown = names.slice(0, 3).join(', ');
  return (
    <p className="mt-0.5 truncate text-[11px] text-amber-200" title={names.join('\n')}>
      {left.length} field{left.length === 1 ? '' : 's'} left: {shown}
      {names.length > 3 ? ` +${names.length - 3} more` : ''}
    </p>
  );
}

/** One short status pill per run: its state, with "auto" when the app pressed Submit itself. */
function StatusPill({ r }: { r: RunSummary }) {
  return (
    <Badge className="shrink-0" color={RUN_COLOR[r.state]}>
      {RUN_LABEL[r.state]}
      {r.autoSubmitted ? ' · auto' : ''}
    </Badge>
  );
}

/** A job that isn't sent yet: one primary action, Finish & submit. */
function InProgressRow({ latest, earlier, onOpen, submitMode }: { latest: RunSummary; earlier: RunSummary[]; onOpen: (id: number) => void; submitMode: SubmitMode }) {
  const toast = useToast();
  const qc = useQueryClient();
  const refresh = () => qc.invalidateQueries({ queryKey: KEY });
  const [confirmRun, setConfirmRun] = useState<RunView | null>(null);
  const [showEarlier, setShowEarlier] = useState(false);
  const finish = useMutation({
    mutationFn: () => api<FinishResult>(`/jobs/${latest.jobId}/application/finish`, { body: {} }),
    onSuccess: (res) => {
      void refresh();
      if (res.action === 'confirm') setConfirmRun(res.run);
      else toast(finishMessage(res), 'info');
    },
    onError: (e) => toast((e as Error).message, 'error'),
  });
  const submit = useMutation({
    mutationFn: () => api<{ run: RunView }>(`/jobs/${latest.jobId}/application/submit`, { body: { confirm: true } }),
    onSuccess: (res) => {
      setConfirmRun(null);
      void refresh();
      toast(res.run.state === 'submitted' ? 'Submitted. The job is marked Applied.' : RUN_LABEL[res.run.state], res.run.state === 'submitted' ? 'success' : 'info');
    },
    onError: (e) => toast((e as Error).message, 'error'),
  });
  const remove = useMutation({
    mutationFn: (runId: number) => api(`/jobs/${latest.jobId}/application/runs/${runId}`, { method: 'DELETE' }),
    onSuccess: refresh,
    onError: (e) => toast((e as Error).message, 'error'),
  });
  const busy = ACTIVE_RUN_STATES.includes(latest.state);
  const note = latest.stale ? 'answers changed since; Finish & submit fills with your current ones' : latest.windowOpen ? 'filled form waiting in its window' : '';
  return (
    <li className="px-6 py-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <div className="min-w-0 flex-1 max-sm:basis-full">
          <p className="truncate text-sm font-medium text-slate-100">{latest.title}</p>
          <p className="truncate text-xs text-slate-400">
            {latest.company} · {timeAgo(latest.startedAt)}
            {note ? ` · ${note}` : ''}
            {latest.captcha ? ' · CAPTCHA on page' : ''}
          </p>
          <LeftLine r={latest} />
          {latest.error && <p className="mt-0.5 truncate text-[11px] text-red-300" title={latest.error}>{latest.error}</p>}
        </div>
        <StatusPill r={latest} />
        <div className="flex shrink-0 items-center gap-1">
          {!busy && (
            <Button size="sm" variant="primary" loading={finish.isPending} disabled={Boolean(confirmRun)} onClick={() => finish.mutate()} title={FINISH_TITLE[submitMode]}>
              Finish &amp; submit
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => onOpen(latest.jobId)} title="The job's Application section: fields, answers and this run">
            Open
          </Button>
          {canRemoveRun(latest) && (
            <Button size="sm" variant="ghost" loading={remove.isPending} onClick={() => remove.mutate(latest.id)} title="Remove this run and its screenshot (the job stays)">
              Remove
            </Button>
          )}
        </div>
      </div>
      {confirmRun && <SubmitConfirm run={confirmRun} busy={submit.isPending} onCancel={() => setConfirmRun(null)} onConfirm={() => submit.mutate()} />}
      {earlier.length > 0 && (
        <div className="mt-1">
          <button type="button" className="inline-block py-1 text-[11px] text-slate-400 underline decoration-slate-600 underline-offset-2 hover:text-accent" aria-expanded={showEarlier} onClick={() => setShowEarlier((o) => !o)}>
            {showEarlier ? 'Hide' : 'Show'} {earlier.length} earlier run{earlier.length === 1 ? '' : 's'}
          </button>
          {showEarlier && (
            <ul className="mt-1 space-y-1 border-l border-slate-800 pl-3">
              {earlier.map((r) => (
                <li key={r.id} className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
                  <span>{timeAgo(r.startedAt)} · {r.counts.filled} filled</span>
                  <StatusPill r={r} />
                  {canRemoveRun(r) && (
                    <Button size="sm" variant="ghost" loading={remove.isPending && remove.variables === r.id} onClick={() => remove.mutate(r.id)}>
                      Remove
                    </Button>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}

/** A sent application: kept for good (it stops a second application), but it can be dismissed from this list. */
function AppliedRow({ run, onOpen }: { run: RunSummary; onOpen: (id: number) => void }) {
  const toast = useToast();
  const qc = useQueryClient();
  const hide = useMutation({
    mutationFn: (hidden: boolean) => api(`/jobs/${run.jobId}/application/runs/${run.id}/hide`, { body: { hidden } }),
    onSuccess: () => qc.invalidateQueries({ queryKey: KEY }),
    onError: (e) => toast((e as Error).message, 'error'),
  });
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-6 py-2.5">
      <div className="min-w-0 flex-1 max-sm:basis-full">
        <p className="truncate text-sm text-slate-200">{run.title}</p>
        <p className="truncate text-xs text-slate-400" title="Sent applications are kept: they stop the app from applying to this job twice.">
          {run.company} · {timeAgo(run.finishedAt ?? run.startedAt)} · kept
        </p>
      </div>
      <StatusPill r={run} />
      <div className="flex shrink-0 items-center gap-1">
        <Button size="sm" variant="ghost" onClick={() => onOpen(run.jobId)}>Open</Button>
        {run.hasScreenshot && (
          <Button size="sm" variant="ghost" onClick={() => openBlob(`/jobs/${run.jobId}/application/run/screenshot`).catch((e) => toast((e as Error).message, 'error'))}>
            Screenshot
          </Button>
        )}
        <Button size="sm" variant="ghost" loading={hide.isPending} onClick={() => hide.mutate(!run.hidden)} title={run.hidden ? 'Show it in this list again' : 'Hide it from this list. It is not deleted: the app still never applies to this job twice.'}>
          {run.hidden ? 'Show in list' : 'Dismiss from list'}
        </Button>
      </div>
    </li>
  );
}

function RecentRuns({ runs, onOpen, submitMode }: { runs: RunSummary[]; onOpen: (id: number) => void; submitMode: SubmitMode }) {
  const toast = useToast();
  const qc = useQueryClient();
  const [appliedOpen, setAppliedOpen] = useState(false);
  const [showDismissed, setShowDismissed] = useState(false);
  const clear = useMutation({
    mutationFn: () => api<{ removed: number }>('/apply/runs/clear-finished', { body: {} }),
    onSuccess: (r) => {
      toast(r.removed ? `Removed ${r.removed} finished run${r.removed === 1 ? '' : 's'}. Sent applications are kept under Applied.` : 'Nothing to clear.', 'success');
      void qc.invalidateQueries({ queryKey: KEY });
    },
    onError: (e) => toast((e as Error).message, 'error'),
  });
  if (runs.length === 0) return <EmptyState title="No applications filled yet">Runs you start from a job's panel show up here.</EmptyState>;
  const groups = groupRunsByJob(runs);
  // A job with a sent run is Applied, whatever ran after it; its sent run is the row.
  const applied = groups.map((g) => [g.latest, ...g.earlier].find(isAppliedRun)).filter((r): r is RunSummary => Boolean(r));
  const appliedJobs = new Set(applied.map((r) => r.jobId));
  const inProgress = groups.filter((g) => !appliedJobs.has(g.latest.jobId));
  const dismissed = applied.filter((r) => r.hidden);
  const visibleApplied = showDismissed ? applied : applied.filter((r) => !r.hidden);
  const removable = runs.filter((r) => canRemoveRun(r) && !(r.windowOpen && (r.state === 'needs_input' || r.state === 'ready_for_review'))).length;
  return (
    <div className="space-y-6">
      <Card
        title="In progress / needs you"
        description="One row per job. Finish & submit opens the form in a Chrome window: the filled one if it's waiting, otherwise a fresh fill with your current answers."
        actions={
          <Button size="sm" variant="ghost" loading={clear.isPending} disabled={removable === 0} onClick={() => clear.mutate()} title="Remove every run that isn't in progress and wasn't sent: failed, cancelled, window closed, and filled forms whose window is gone. Sent applications are kept.">
            Clear finished{removable ? ` (${removable})` : ''}
          </Button>
        }
      >
        {inProgress.length === 0 ? (
          <p className="text-sm text-slate-400">Nothing waiting. Applications you've sent are under Applied.</p>
        ) : (
          <ul data-runs="in-progress" className="-mx-6 -my-5 divide-y divide-slate-800">
            {inProgress.map((g) => (
              <InProgressRow key={g.latest.jobId} latest={g.latest} earlier={g.earlier} onOpen={onOpen} submitMode={submitMode} />
            ))}
          </ul>
        )}
      </Card>
      {applied.length > 0 && (
        <Card
          title={
            <button type="button" className="inline-flex min-h-11 items-center gap-2 text-left" aria-expanded={appliedOpen} onClick={() => setAppliedOpen((o) => !o)}>
              Applied ({applied.length - dismissed.length})
              <span className="text-xs font-normal text-slate-400">{appliedOpen ? 'Hide' : 'Show'}</span>
            </button>
          }
          description="Sent applications are kept so the app never applies twice. Dismiss one to hide it here; it isn't deleted."
          actions={
            dismissed.length > 0 && appliedOpen ? (
              <Button size="sm" variant="ghost" aria-pressed={showDismissed} onClick={() => setShowDismissed((s) => !s)}>
                {showDismissed ? 'Hide dismissed' : `Show ${dismissed.length} dismissed`}
              </Button>
            ) : undefined
          }
        >
          {appliedOpen ? (
            visibleApplied.length ? (
              <ul className="-mx-6 -my-5 divide-y divide-slate-800">
                {visibleApplied.map((r) => (
                  <AppliedRow key={r.id} run={r} onOpen={onOpen} />
                ))}
              </ul>
            ) : (
              <p className="text-sm text-slate-400">Every sent application is dismissed from this list.</p>
            )
          ) : (
            <p className="text-sm text-slate-400">
              {applied.length - dismissed.length} sent application{applied.length - dismissed.length === 1 ? '' : 's'}
              {dismissed.length ? `, ${dismissed.length} dismissed` : ''}.
            </p>
          )}
        </Card>
      )}
    </div>
  );
}

/** Where the app is filling applications, what it left for you, and what it filled before. */
export function ApplyingPage() {
  const [open, setOpen] = useState<{ id: number; focus?: 'application' } | null>(null);
  const setOpenId = (id: number) => setOpen({ id });
  // Recent runs › Open: straight to the job's Application section (fields, answers and the run), not the description.
  const openApplication = (id: number) => setOpen({ id, focus: 'application' });
  const settingsQ = useQuery({ queryKey: ['settings'], queryFn: () => api<{ settings: { submitMode: SubmitMode } }>('/settings') });
  const submitMode: SubmitMode = settingsQ.data?.settings.submitMode ?? 'manual';
  const q = useQuery({
    queryKey: KEY,
    queryFn: () => api<ApplyOverview>('/apply/overview'),
    // Refresh only while a run is in progress (the same rule as the job panel); otherwise it's static.
    refetchInterval: (query) => (query.state.data?.active && ACTIVE_RUN_STATES.includes(query.state.data.active.state) ? 1500 : false),
  });
  const d = q.data;
  return (
    <div className="content-page">
      <div className="content-container max-w-5xl space-y-6">
        <div className="page-heading">
          <div>
            <p className="eyebrow">AUTO-APPLY</p>
            <PageTitle em="Applying">Applying.</PageTitle>
            <p className="page-description">What the app is filling right now, the questions it left for you, and its recent runs.</p>
          </div>
        </div>
        {!d ? (
          <p className="text-sm text-slate-400">{q.error ? (q.error as Error).message : 'Loading…'}</p>
        ) : (
          <>
            {(d.activeAll ?? (d.active ? [d.active] : [])).length === 0 ? (
              <NowApplying run={null} onOpen={openApplication} />
            ) : (
              (d.activeAll ?? [d.active!]).map((r) => <NowApplying key={r.id} run={r} onOpen={openApplication} />)
            )}
            <ReadyToFillSection onOpen={setOpenId} />
            <QueueSection onOpen={setOpenId} />
            <OpenQuestionsSection data={d.openQuestions} suggestions={Boolean(d.suggestions)} onOpen={setOpenId} />
            <RecentRuns runs={d.recent.filter((r) => !(d.activeAll ?? (d.active ? [d.active] : [])).some((a) => a.jobId === r.jobId))} onOpen={openApplication} submitMode={submitMode} />
          </>
        )}
      </div>
      {open !== null && <JobPanel key={`${open.id}-${open.focus ?? ''}`} id={open.id} focus={open.focus} onClose={() => setOpen(null)} />}
    </div>
  );
}
