import { useCallback, useEffect, useState, type CSSProperties, type ReactNode } from 'react';
import type { Asset, Project, ProviderMode } from '../../../shared';
import type { SpendSummary } from '../../data/fixtures';
import { ApiError, estimateUsdMicros, isActive, type Estimate, type GenerateRequest, type Production, type ProductionApi } from '../../data/production';
import { Link, stagePath } from '../../route';
import { Button } from '../../ui/Button';
import { EmptyState } from '../../ui/EmptyState';
import { ArrowRightIcon, CrossIcon, LockIcon } from '../../ui/icons';
import { StatusMarker } from '../../ui/StatusMarker';
import { ledgerPopoverId, spendLevel, usd } from '../../ui/SpendMeter';
import { Inspector } from './Inspector';
import { JobRow } from './JobRow';
import { batchPlans, castChips, estimateLabel, modelLabel, pad2, paidLock, seconds, shotViews, type BatchPlan, type ShotView } from './model';
import { ShotCard } from './ShotCard';
import { useNow, useProduction } from './useProduction';

type Props = { project: Project; api: ProductionApi; onSpend: (spend: SpendSummary) => void };

/** `?shot=<id>` opens that shot's inspector: the review strip links here. */
const shotFromUrl = () => new URLSearchParams(window.location.search).get('shot');

export function BoardScreen({ project, api, onSpend }: Props) {
  const { load, refresh, retry } = useProduction(api, onSpend);
  const [selected, setSelected] = useState<string | null>(shotFromUrl);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<{ message: string; missingClips: boolean } | null>(null);

  const run = useCallback(async (action: () => Promise<unknown>) => {
    setBusy(true);
    setActionError(null);
    try { await action(); } catch (error) {
      setActionError({ message: error instanceof Error ? error.message : String(error), missingClips: error instanceof ApiError && error.status === 409 });
    }
    await refresh();
    setBusy(false);
  }, [refresh]);

  const close = useCallback(() => {
    const id = selected;
    setSelected(null);
    if (id) requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-shot="${id}"]`)?.focus());
  }, [selected]);

  if (load.status !== 'ready') {
    return (
      <main className="board">
        <BoardHeader summary={load.status === 'loading' ? 'loading…' : 'not loaded'} />
        <div className="board-body">
          {load.status === 'loading'
            ? <p role="status" className="text-fg-3 inline-flex items-center gap-2"><span className="spin" aria-hidden="true" />Loading shots…</p>
            : (
              <div className="banner err" role="alert">
                <CrossIcon className="i size-[18px] text-red-text" />
                <div className="flex-1 flex flex-col gap-0.5">
                  <span className="what">Production did not load.</span>
                  <span className="text-13 text-fg-2">{load.message}. Running jobs keep going on the server, and nothing was charged by this page.</span>
                </div>
                <Button size="sm" onClick={retry}>Try again</Button>
              </div>
            )}
        </div>
      </main>
    );
  }
  // every start asks the spend module for its estimate first, as the generate route expects; one request per shot or one `missing` batch
  // a failure after some requests started reports what did start; nothing is retried behind the user's back
  const start = (requests: GenerateRequest[]) => run(async () => {
    let started = 0;
    for (const request of requests) {
      try {
        const estimate = await api.estimate(request);
        if (estimate.blockedReason) throw new Error(`${estimate.blockedReason} Nothing was reserved.`);
        await api.generate(request);
        started += 1;
      } catch (error) {
        if (started === 0) throw error;
        throw new Error(`Started ${started} of ${requests.length}. The rest did not start: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  });
  return <Board project={project} data={load.data} api={api} selected={selected} onSelect={setSelected} onClose={close} busy={busy} run={run} start={start} actionError={actionError} />;
}

function BoardHeader({ summary, children }: { summary: string; children?: ReactNode }) {
  return (
    <div className="board-h">
      <div className="flex flex-col gap-0.5">
        <h1 className="text-20 font-semibold">Production</h1>
        <p className="text-13 text-fg-3 num">{summary}</p>
      </div>
      {children && <div className="flex items-center gap-3 ml-auto">{children}</div>}
    </div>
  );
}

type BoardProps = {
  project: Project; data: Production; api: ProductionApi; selected: string | null; onSelect: (id: string) => void; onClose: () => void;
  busy: boolean; run: (action: () => Promise<unknown>) => Promise<void>; start: (requests: GenerateRequest[]) => Promise<void>; actionError: { message: string; missingClips: boolean } | null;
};

function Board({ project, data, api, selected, onSelect, onClose, busy, run, start, actionError }: BoardProps) {
  const provider = project.providerMode;
  const views = shotViews(data);
  const running = data.jobs.filter(isActive);
  const now = useNow(running.length > 0);
  const index = views.findIndex((v) => v.shot.id === selected);
  const open = index >= 0 ? views[index] : null;

  // Esc closes the inspector; ←/→ step shots while it is open, except while typing
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { onClose(); return; }
      const typing = event.target instanceof HTMLElement && event.target.matches('input, textarea');
      if (typing || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return;
      const next = views[index + (event.key === 'ArrowRight' ? 1 : -1)];
      if (next) { event.preventDefault(); onSelect(next.shot.id); }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, index, views, onClose, onSelect]);

  if (data.shotList?.status !== 'approved' || views.length === 0) {
    const list = data.shotList;
    return (
      <main className="board">
        <BoardHeader summary={`no shots · shot list ${list ? 'not approved' : 'not written'}`} />
        <div className="board-body">
          <EmptyState title="No shots yet">
            <p className="text-fg-2 max-w-[520px] -mt-4">
              An approved shot list creates one card per shot here.
              {list && ` Your shot list is drafted (${list.content.shots.length} shots, ${seconds(list.content.shots.reduce((sum, s) => sum + s.durationSeconds, 0))}) but not approved yet.`}
            </p>
            <div className="flex items-center gap-4">
              <Link href={stagePath(project.id, 'story')} className="btn primary no-underline">Review shot list<ArrowRightIcon /></Link>
              <StatusMarker tone={list?.status === 'stale' ? 'stale' : 'draft'}>{list ? `shot list v${list.version} ${list.status}` : 'shot list not written'}</StatusMarker>
            </div>
          </EmptyState>
        </div>
      </main>
    );
  }

  const level = spendLevel(data.spend);
  const { staleKeyframes, missingClips } = batchPlans(views, provider);
  const batch = running.find((j) => j.type !== 'assemble');
  const assembling = running.find((j) => j.type === 'assemble');
  const withClip = views.filter((v) => v.clip).length;
  const failed = views.filter((v) => v.failure);
  const partial = failed.length > 0 ? failed[0].failure!.job : null;
  const partialBatch = partial && partial.items.length > 1 ? partial : null;
  const retryUsd = failed.reduce((sum, v) => sum + estimateUsdMicros(v.failure!.job.type === 'clips' ? 'clips' : 'keyframes', v.shot, provider), 0);
  const retryLock = paidLock(data.spend, provider, retryUsd);
  const stopped = level === 'stop' && provider === 'fal';
  const noClip = views.filter((v) => !v.clip);
  const missing = noClip.length;

  // one filled primary per view: the inspector's when open, else the board's next step
  const primary = open ? null
    : partialBatch && !retryLock ? 'retry'
    : missingClips.shots.length > 0 && !paidLock(data.spend, provider, missingClips.usdMicros) && !batch ? 'clips'
    : missing === 0 ? 'assemble' : null;

  // $0 and allowed at the stop; the route refuses (409) while a shot has no clip, and the board names which
  const assemble = () => run(() => api.assemble());

  const summary = [
    `${views.length} shots`,
    seconds(views.reduce((sum, v) => sum + v.shot.durationSeconds, 0)),
    `clips ${withClip} of ${views.length}`,
    batch && '1 batch running',
    failed.length > 0 && `${failed.length} failed`,
  ].filter(Boolean).join(' · ');

  const actions = (view: ShotView) => ({
    generate: (type: 'keyframes' | 'clips') => start([{ kind: type === 'clips' ? 'clip' : 'keyframe', target: { scope: 'shot', shotId: view.shot.id } }]),
    estimate: (type: 'keyframes' | 'clips') => api.estimate({ kind: type === 'clips' ? 'clip' : 'keyframe', target: { scope: 'shot', shotId: view.shot.id } }),
    useVersion: (asset: Asset) => run(() => api.useVersion(view.shot.id, asset.kind === 'clip' ? 'clip' : 'keyframe', asset.id)),
    update: (edit: Parameters<ProductionApi['updateShot']>[1]) => run(() => api.updateShot(view.shot.id, edit)),
  });

  return (
    <div className="board-layout" data-inspector={open ? true : undefined}>
      <main className="board">
        <BoardHeader summary={summary}>
          {batch ? (
            <Button busy>{batch.type === 'clips' ? `Generating ${batch.progressTotal} ${batch.progressTotal === 1 ? 'clip' : 'clips'}` : `Redrawing ${batch.progressTotal} keyframes`}</Button>
          ) : (
            <>
              {staleKeyframes.shots.length > 0 && <BulkAction plan={staleKeyframes} provider={provider} spend={data.spend} variant="text" busy={busy} api={api} requests={staleKeyframes.shots.map((s) => ({ kind: 'keyframe', target: { scope: 'shot', shotId: s.id } }))} onStart={start} />}
              {missingClips.shots.length > 0 && <BulkAction plan={missingClips} provider={provider} spend={data.spend} variant={primary === 'clips' ? 'primary' : 'secondary'} busy={busy} api={api} requests={[{ kind: 'clip', target: { scope: 'missing' } }]} onStart={start} />}
            </>
          )}
          <Button variant={primary === 'assemble' ? 'primary' : 'secondary'} estimate="$0" disabled={busy || Boolean(batch)} busy={Boolean(assembling)} onClick={assemble}>
            {assembling ? 'Assembling' : 'Assemble'}
          </Button>
        </BoardHeader>

        <div className="board-body">
          {actionError?.missingClips && noClip.length > 0 ? (
            <div className="banner err" role="alert">
              <CrossIcon className="i size-[18px] text-red-text" />
              <div className="flex-1 flex flex-col gap-0.5">
                <span className="what num">Assembly needs a clip for every shot. {noClip.length === 1 ? 'Shot' : 'Shots'} {noClip.map((v) => pad2(v.shot.ordinal)).join(', ')} {noClip.length === 1 ? 'has' : 'have'} none.</span>
                <span className="text-13 text-fg-2">Nothing was started or charged. Give {noClip.length === 1 ? 'it a clip' : 'each a clip'}, then assemble again.</span>
              </div>
              <Button size="sm" onClick={() => onSelect(noClip[0].shot.id)}>Open shot {pad2(noClip[0].shot.ordinal)}</Button>
            </div>
          ) : actionError && !actionError.missingClips && (
            <div className="banner err" role="alert">
              <CrossIcon className="i size-[18px] text-red-text" />
              <div className="flex-1 flex flex-col gap-0.5"><span className="what">That did not start.</span><span className="text-13 text-fg-2">{actionError.message}</span></div>
              <Button variant="text" popoverTarget={ledgerPopoverId}>Open ledger</Button>
            </div>
          )}
          {running.map((job) => <JobRow key={job.id} job={job} views={views} now={now} onCancelQueued={() => run(() => api.cancelQueued(job.id))} />)}
          {partialBatch && (
            <div className="banner err" role="alert">
              <CrossIcon className="i size-[18px] text-red-text" />
              <div className="flex-1 flex flex-col gap-0.5">
                <span className="what num">
                  {partialBatch.progressCurrent} of {partialBatch.items.length} {partialBatch.type === 'clips' ? 'clips' : 'keyframes'} finished.{' '}
                  {failed.length === 1 ? `Shot ${pad2(failed[0].shot.ordinal)} failed.` : `${failed.length} shots failed.`}
                </span>
                <span className="text-13 text-fg-2">
                  {failed[0].failure!.item.error?.cause}{' '}
                  {failed[0].failure!.item.error?.mayHaveBeenCharged
                    ? `It may have been charged: ${usd(failed[0].failure!.item.error.heldUsdMicros)} stays reserved until fal confirms.`
                    : `It was not charged: ${usd(failed.reduce((s, v) => s + (v.failure!.item.error?.heldUsdMicros ?? 0), 0))} was released.`}{' '}
                  The {partialBatch.progressCurrent} finished {partialBatch.progressCurrent === 1 ? 'clip is' : 'clips are'} kept.
                </span>
                {retryLock && !stopped && <span className="lock-reason"><LockIcon className="i size-3.5" />{retryLock}</span>}
              </div>
              <Button variant="text" onClick={() => onSelect(failed[0].shot.id)}>Details</Button>
              <Button variant={primary === 'retry' ? 'primary' : 'secondary'} estimate={estimateLabel(retryUsd, provider)} disabled={busy || Boolean(retryLock)}
                onClick={() => start(failed.map((v) => ({ kind: 'clip', target: { scope: 'shot', shotId: v.shot.id } })))}>
                {retryLock && <LockIcon />}Retry {failed.length} failed {failed.length === 1 ? 'clip' : 'clips'}
              </Button>
            </div>
          )}
          {stopped && (
            <div className="banner err" role="status">
              <LockIcon className="i size-[18px] text-red-text" />
              <div className="flex-1 flex flex-col gap-0.5">
                <span className="what num">Planned spend reached: {usd(data.spend.settledUsdMicros + data.spend.reservedUsdMicros)} of {usd(data.spend.plannedCapUsdMicros, { whole: true })}. Paid generation is off.</span>
                <span className="text-13 text-fg-2">Assembly still works with the clips you have. The last {usd(data.spend.hardCapUsdMicros - data.spend.plannedCapUsdMicros, { whole: true })} before the {usd(data.spend.hardCapUsdMicros, { whole: true })} hard stop is not used for retries.</span>
              </div>
              <Button variant="text" popoverTarget={ledgerPopoverId}>Open ledger</Button>
            </div>
          )}

          <ol className="shot-grid" aria-label="Shots in timeline order">
            {views.map((view) => (
              <li key={view.shot.id}>
                <ShotCard view={view} total={views.length} cast={castChips(data.bible)} provider={provider} spend={data.spend} now={now} selected={view.shot.id === selected} onOpen={() => onSelect(view.shot.id)} />
              </li>
            ))}
          </ol>
        </div>
      </main>

      {open && (
        <>
          <button type="button" className="scrim" aria-label="Close inspector" tabIndex={-1} onClick={onClose} />
          <Inspector view={open} index={index} total={views.length} provider={provider} spend={data.spend} bible={data.bible} busy={busy} onClose={onClose} actions={actions(open)} />
        </>
      )}
    </div>
  );
}

type BulkProps = { plan: BatchPlan; provider: ProviderMode; spend: SpendSummary; variant: 'primary' | 'secondary' | 'text'; busy: boolean; api: ProductionApi; requests: GenerateRequest[]; onStart: (requests: GenerateRequest[]) => void };

/** A bulk action never starts on one click: its popover lists the spend module's estimate (calls, per-call prices, the most it can reserve). */
function BulkAction({ plan, provider, spend, variant, busy, api, requests, onStart }: BulkProps) {
  const n = plan.shots.length;
  const key = JSON.stringify(requests);
  // one estimate per request, summed; per-call prices follow shot order
  const [estimates, setEstimates] = useState<Estimate[] | null>(null);
  useEffect(() => {
    let live = true;
    setEstimates(null);
    void Promise.all((JSON.parse(key) as GenerateRequest[]).map((request) => api.estimate(request))).then((result) => { if (live) setEstimates(result); }, () => undefined);
    return () => { live = false; };
  }, [api, key]);
  const perCall = estimates?.flatMap((e) => e.perCallUsdMicros) ?? null;
  const maxReservation = estimates?.reduce((sum, e) => sum + e.maxReservationUsdMicros, 0) ?? null;
  const blocked = estimates?.find((e) => e.blockedReason)?.blockedReason ?? null;
  const id = `confirm-${plan.type}`;
  const label = plan.type === 'clips' ? `Generate ${n} missing ${n === 1 ? 'clip' : 'clips'}` : `Redo ${n} stale ${n === 1 ? 'keyframe' : 'keyframes'}`;
  const lock = blocked ?? paidLock(spend, provider, plan.usdMicros);
  const model = plan.type === 'clips' ? 'wan 2.7 image-to-video · 720p' : 'flux-3 klein · 1K';
  const anchor = { anchorName: `--${id}` } as CSSProperties;
  return (
    <>
      <Button variant={lock ? 'secondary' : variant} estimate={estimateLabel(plan.usdMicros, provider, n > 1)} disabled={busy || Boolean(lock)} title={lock ?? undefined}
        popoverTarget={id} style={anchor}>
        {lock && <LockIcon />}{label}
      </Button>
      <div id={id} popover="auto" className="popover confirm" role="dialog" aria-labelledby={`${id}-h`} style={{ positionAnchor: `--${id}` } as CSSProperties}>
        <h2 id={`${id}-h`} className="text-14 font-semibold">{label}</h2>
        <p className="text-12 text-fg-3">{n} {n === 1 ? 'call' : 'calls'} · {provider === 'mock' ? 'mock · $0' : model}</p>
        <table className="ptable">
          <thead><tr><th>Shot</th><th>Length</th><th className="r">Max</th></tr></thead>
          <tbody>{plan.shots.map((shot, index) => (
            <tr key={shot.id}><td className="m num">{pad2(shot.ordinal)}</td><td className="num">{seconds(shot.durationSeconds)}</td><td className="r">{perCall?.[index] !== undefined ? usd(perCall[index]) : '…'}</td></tr>
          ))}</tbody>
        </table>
        <p className="text-12 text-fg-3">
          {provider === 'mock' ? 'Mock work costs nothing and makes no network calls.'
            : `Each call reserves its price before it is sent; whatever a call does not use is released. ${modelLabel(plan.type === 'clips' ? 'fal-ai/wan/v2.7/image-to-video' : 'blackforestlabs/flux-3/klein/edit-image')} runs one call at a time.`}
        </p>
        <div className="flex justify-end gap-2">
          <Button variant="text" popoverTarget={id} popoverTargetAction="hide">Cancel</Button>
          <Button variant="primary" popoverTarget={id} popoverTargetAction="hide" onClick={() => onStart(requests)} disabled={busy || maxReservation === null || Boolean(lock)}>
            {provider === 'mock' ? `Start ${n} mock ${plan.type === 'clips' ? (n === 1 ? 'clip' : 'clips') : (n === 1 ? 'keyframe' : 'keyframes')}` : `Reserve up to ${usd(maxReservation ?? plan.usdMicros)} and start`}
          </Button>
        </div>
      </div>
    </>
  );
}
