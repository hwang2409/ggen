import { useEffect, useState } from 'react';
import type { SpendSummary } from '../data/fixtures';
import type { BibleInput, Document, DocumentKind, Project } from '../../shared';
import { approvedOf, downstreamOf, latest, standInLabel, upstreamOf, type ContentOf, type WorkshopApi, type WorkshopData } from '../data/workshop';
import { Link, stagePath, useLeaveGuard } from '../route';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { AlertIcon, ArrowRightIcon, CrossIcon, LockIcon } from '../ui/icons';
import { SideSheet } from '../ui/SideSheet';
import { StatusMarker } from '../ui/StatusMarker';
import { Chip, initials, Tag } from '../ui/Tag';
import { BibleDoc, fieldId, ScriptDoc, sectionId, ShotListDoc } from './workshop/editors';
import { chargeNote, estimateLabel, messageOf, paidLocked, useElapsed, useWorkshopData } from './workshop/useWorkshop';
import { clean, validate, type Issues } from './workshop/validate';

const kinds: DocumentKind[] = ['bible', 'script', 'shot_list'];
const names: Record<DocumentKind, { rail: string; title: string; noun: string }> = {
  bible: { rail: 'Bible', title: 'Series bible', noun: 'bible' },
  script: { rail: 'Episode', title: 'Episode script', noun: 'episode script' },
  shot_list: { rail: 'Shots', title: 'Shot list', noun: 'shot list' },
};
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

type Props = { project: Project; spend: SpendSummary; api: WorkshopApi };

/** Story workshop: stage rail (bible, episode, shots), the selected paper document, continuity rail. */
export function WorkshopScreen({ project, spend, api }: Props) {
  const { load, retry, refresh } = useWorkshopData(api, project);
  if (load.status === 'loading') {
    return <main className="flex-1 px-16 py-14"><p role="status" className="text-fg-3 inline-flex items-center gap-2"><span className="spin" aria-hidden="true" />Loading the story…</p></main>;
  }
  if (load.status === 'error') {
    return (
      <main className="flex-1 px-16 py-14 max-w-[880px]">
        <div className="banner err" role="alert">
          <CrossIcon className="i size-[18px] text-red-text" />
          <div className="flex-1 flex flex-col gap-0.5">
            <span className="what">The story did not load.</span>
            <span className="text-12 text-fg-3">{load.message}. Nothing was charged, and no version changed.</span>
          </div>
          <Button size="sm" onClick={retry}>Try again</Button>
        </div>
      </main>
    );
  }
  return <Workshop project={project} spend={spend} api={api} data={load.data} refresh={refresh} />;
}

/** `failure` replaces the action's failure when this phase fails after an earlier phase already wrote something. */
type Busy = { action: 'generate' | 'save' | 'approve'; kind: DocumentKind; startedAt: number; failure?: Omit<Failure, 'detail' | 'kind'> };
type Failure = { kind: DocumentKind; title: string; detail: string; retry: () => void; retryLabel: string; estimate?: string };

function Workshop({ project, spend, api, data, refresh }: Props & { data: WorkshopData; refresh: () => Promise<WorkshopData> }) {
  // open on the first document still waiting for approval
  const [kind, setKind] = useState<DocumentKind>(() => kinds.find((k) => latest(data.documents, k)?.status !== 'approved') ?? 'shot_list');
  const [viewing, setViewing] = useState<Partial<Record<DocumentKind, number>>>({});
  const [drafts, setDrafts] = useState<Record<string, ContentOf<DocumentKind>>>({});
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [confirmRegen, setConfirmRegen] = useState(false);
  const [scrollTarget, setScrollTarget] = useState<string | null>(null);
  const [continuityOpen, setContinuityOpen] = useState(false);
  const elapsed = useElapsed(busy?.action === 'generate' ? busy.startedAt : undefined);

  useEffect(() => {
    if (!scrollTarget) return;
    document.getElementById(sectionId(scrollTarget))?.scrollIntoView?.({ block: 'start' });
    setScrollTarget(null);
  }, [scrollTarget, kind]);

  const docsOf = (k: DocumentKind) => data.documents.filter((d) => d.kind === k).sort((a, b) => b.version - a.version);
  const latestDoc = latest(data.documents, kind);
  const doc = docsOf(kind).find((d) => d.version === viewing[kind]) ?? latestDoc;
  const viewingOld = Boolean(doc && latestDoc && doc.version !== latestDoc.version);
  const upKind = upstreamOf[kind];
  const upstream = upKind ? latest(data.documents, upKind) : undefined;
  const upstreamReady = !upKind || upstream?.status === 'approved';
  const content = doc ? (drafts[doc.id] ?? doc.content) : undefined;
  const dirty = Boolean(doc && !same(content, doc.content));
  const allIssues: Issues = doc && content ? validate(kind, content) : {};
  const shown = attempted ? allIssues : Object.fromEntries(Object.entries(allIssues).filter(([path]) => touched.has(path)));
  const issueCount = Object.keys(allIssues).length;
  const estimate = data.estimates.document;
  const locked = paidLocked(project, spend) && estimate > 0;
  const bible = approvedOf(data.documents, 'bible') ?? (latest(data.documents, 'bible') as Extract<Document, { kind: 'bible' }> | undefined);
  const unsaved = data.documents.filter((d) => drafts[d.id] && !same(drafts[d.id], d.content)).map((d) => `${names[d.kind].noun} v${d.version}`);
  useLeaveGuard(unsaved.length ? `Leave without saving your edits to the ${unsaved.join(' and ')}? They are not stored anywhere yet.` : null);

  const select = (k: DocumentKind, section?: string) => {
    setKind(k);
    setConfirmRegen(false);
    setAttempted(false);
    setTouched(new Set());
    if (section) setScrollTarget(section);
  };
  const resetEdits = (k: DocumentKind, id: string | undefined) => {
    setDrafts((all) => Object.fromEntries(Object.entries(all).filter(([key]) => key !== id)));
    setViewing((v) => ({ ...v, [k]: undefined }));
    setAttempted(false);
    setTouched(new Set());
  };
  const checkValid = () => {
    if (!issueCount) return true;
    setAttempted(true);
    const first = document.getElementById(fieldId(Object.keys(allIssues)[0]));
    first?.closest('details')?.setAttribute('open', '');
    first?.scrollIntoView?.({ block: 'center' });
    first?.focus({ preventScroll: true });
    return false;
  };
  /** Runs one action; `phase` moves the busy state on (approve, then write the next document) so a failure names the right step. */
  const run = async (first: Busy, work: (phase: (b: Busy) => void) => Promise<void>, fail: Omit<Failure, 'detail' | 'kind'>) => {
    let current = first;
    const phase = (b: Busy) => { current = b; setBusy(b); };
    phase(first);
    setFailure(null);
    setConfirmRegen(false);
    try {
      await work(phase);
    } catch (error) {
      const wrote = current.action === 'generate';
      if (current.failure) return setFailure({ ...current.failure, kind: current.kind, detail: `${messageOf(error)}.` });
      setFailure({ ...fail, kind: current.kind, title: wrote ? `The ${names[current.kind].noun} was not written.` : fail.title,
        detail: `${messageOf(error)}.${wrote ? ` ${chargeNote(estimate)}` : ''}`,
        ...(wrote && current.kind !== first.kind ? { retry: () => void generate(current.kind), estimate: estimateLabel(estimate) } : {}) });
    } finally {
      setBusy(null);
    }
  };
  const generate = (k: DocumentKind) => run({ action: 'generate', kind: k, startedAt: Date.now() }, async () => {
    await api.generateDocument(project, k);
    resetEdits(k, latest(data.documents, k)?.id);
    await refresh();
  }, { title: '', retry: () => generate(k), retryLabel: 'Try again', estimate: estimateLabel(estimate) });

  const save = () => {
    if (!doc || !content || !checkValid()) return;
    const input = { kind, content: clean(kind, content), sourceDocumentId: doc.sourceDocumentId } as Parameters<WorkshopApi['saveDocument']>[1];
    void run({ action: 'save', kind, startedAt: Date.now() }, async () => {
      await api.saveDocument(project.id, input);
      resetEdits(kind, doc.id);
      await refresh();
    }, { title: `${names[kind].title} was not saved.`, retry: save, retryLabel: 'Try again' });
  };

  const approve = () => {
    if (!doc || !content || !checkValid()) return;
    void run({ action: 'approve', kind, startedAt: Date.now() }, async (phase) => {
      if (dirty) {
        const saved = await api.saveDocument(project.id, { kind, content: clean(kind, content), sourceDocumentId: doc.sourceDocumentId } as Parameters<WorkshopApi['saveDocument']>[1]);
        resetEdits(kind, doc.id);
        // the edits are stored now: a later failure must say so, and its retry only approves, never saves again
        phase({ action: 'approve', kind, startedAt: Date.now(), failure: { title: `Saved as v${saved.version}, but not approved.`, retry: () => void approveSaved(saved), retryLabel: `Approve v${saved.version}` } });
        await refresh();
        await api.setDocumentStatus(saved.id, 'approved');
      } else {
        await api.setDocumentStatus(doc.id, 'approved');
      }
      const fresh = await refresh();
      const next = downstreamOf[kind];
      if (next && !latest(fresh.documents, next) && !locked) {
        select(next);
        phase({ action: 'generate', kind: next, startedAt: Date.now() });
        await api.generateDocument(project, next);
        await refresh();
      }
    }, { title: `${names[kind].title} was not approved.`, retry: approve, retryLabel: 'Try again' });
  };

  const approveSaved = (saved: Document) => run({ action: 'approve', kind: saved.kind, startedAt: Date.now() }, async () => {
    await api.setDocumentStatus(saved.id, 'approved');
    await refresh();
  }, { title: `${names[saved.kind].title} v${saved.version} was not approved.`, retry: () => void approveSaved(saved), retryLabel: `Approve v${saved.version}` });

  const regenerate = () => {
    if (dirty && !confirmRegen) return setConfirmRegen(true);
    void generate(kind);
  };

  const lockReason = <p className="text-12 text-fg-3 inline-flex items-center gap-1.5"><LockIcon className="i size-3.5" />Planned spend reached. Paid writing is off; switch this project to mock to keep going.</p>;
  const busyHere = busy?.kind === kind ? busy : null;
  const failureHere = failure?.kind === kind ? failure : null;
  const next = downstreamOf[kind];
  const nextMissing = next && !latest(data.documents, next);

  const primary = () => {
    if (!doc || !latestDoc) return null;
    if (viewingOld) return <Button variant="primary" busy={busyHere?.action === 'save'} disabled={Boolean(busy)} onClick={save}>Restore as v{latestDoc.version + 1}</Button>;
    if (doc.status === 'approved' && !dirty) {
      if (next) return <Button variant="primary" onClick={() => select(next)}>Open {names[next].noun}<ArrowRightIcon /></Button>;
      return <Link href={stagePath(project.id, 'cast')} className="btn primary no-underline">Cast references<ArrowRightIcon /></Link>;
    }
    const writes = nextMissing && !locked;
    const label = doc.status === 'stale' && !dirty ? `Keep v${doc.version} and approve` : writes ? `Approve & write ${names[next!].noun}` : `Approve ${names[kind].noun}`;
    return <Button variant="primary" busy={busyHere?.action === 'approve'} disabled={Boolean(busy)} onClick={approve} estimate={writes ? estimateLabel(estimate) : undefined}>{label}</Button>;
  };

  const status = (d: Document | undefined) => {
    if (!d) return <StatusMarker tone="draft">not written</StatusMarker>;
    return <StatusMarker tone={d.status}>{d.status === 'approved' ? `v${d.version} approved` : `v${d.version} ${d.status}`}</StatusMarker>;
  };

  const continuity = <Continuity bible={bible?.content} />;

  return (
    <div className="flex flex-1 min-h-0 items-stretch">
      <div className="flex-none bg-ink-1 border-r border-line">
      <nav className="rail rail-sticky !border-0 !gap-6 max-[1279px]:!w-14 max-[1279px]:!px-1.5" aria-label="Story outline">
        {kinds.map((k) => {
          const d = latest(data.documents, k);
          const c = d && (drafts[d.id] ?? d.content);
          const up = upstreamOf[k] && latest(data.documents, upstreamOf[k]!);
          return (
            <div key={k} className="flex flex-col gap-1">
              <button type="button" className="rail-item max-[1279px]:!px-0 max-[1279px]:justify-center max-[1279px]:flex-col max-[1279px]:!gap-1" aria-current={k === kind} onClick={() => select(k)}>
                <span className="max-[1279px]:sr-only">{names[k].rail}</span>
                <span aria-hidden="true" className="min-[1280px]:hidden text-12">{names[k].rail.slice(0, 2)}</span>
                <span className="max-[1279px]:[&_.st]:text-[0px] max-[1279px]:[&_.st]:gap-0">{status(d)}</span>
              </button>
              {d?.status === 'stale' && up && <p className="text-12 text-amber px-2.5 max-[1279px]:hidden">source changed — {names[upstreamOf[k]!].rail.toLowerCase()} v{up.version} {up.status === 'approved' ? 'approved' : 'edited'}</p>}
              {c && <div className="flex flex-col max-[1279px]:hidden">{subItems(k, c).map((item) => (
                <button key={item.key} type="button" className="rail-sub" onClick={() => select(k, item.key)}><span>{item.label}</span>{item.aside}</button>
              ))}</div>}
            </div>
          );
        })}
        {docsOf(kind).length > 0 && (
          <div className="mt-auto pt-4 border-t border-line flex flex-col gap-1 max-[1279px]:hidden">
            <h2 className="text-12 text-fg-3 font-medium">{names[kind].rail} versions</h2>
            {docsOf(kind).map((d) => (
              <button key={d.id} type="button" className="rail-sub !px-0 !text-12" aria-current={d.version === doc?.version}
                onClick={() => setViewing((v) => ({ ...v, [kind]: d === latestDoc ? undefined : d.version }))}>
                <span className={d.version === doc?.version ? 'text-fg' : undefined}>v{d.version} · {d.status}</span><span className="num">{time(d.updatedAt)}</span>
              </button>
            ))}
          </div>
        )}
      </nav>
      </div>

      <main className="flex-1 min-w-0 px-8 pt-6 pb-12 flex flex-col items-center gap-6">
        <div className="w-[720px] max-w-full flex items-center gap-4 flex-wrap">
          <div className="flex flex-col mr-auto min-w-0">
            <h1 className="text-14 font-medium">{names[kind].title}</h1>
            <span className="text-12 text-fg-3 num">
              {!doc ? 'not written yet' : viewingOld ? `viewing v${doc.version} · v${latestDoc!.version} is the latest` : `v${doc.version} · ${doc.status}${dirty ? ' · unsaved edits' : ''}`}
              {attempted && issueCount > 0 && <span className="text-red-text"> · {issueCount === 1 ? '1 field needs' : `${issueCount} fields need`} fixing</span>}
            </span>
          </div>
          <Button className="min-[1280px]:hidden" size="sm" onClick={() => setContinuityOpen(true)}>Continuity</Button>
          {doc && viewingOld && <Button variant="text" onClick={() => setViewing((v) => ({ ...v, [kind]: undefined }))}>Back to v{latestDoc!.version}</Button>}
          {doc && !viewingOld && (
            <>
              <Button variant="text" onClick={regenerate} disabled={Boolean(busy) || !upstreamReady || locked} estimate={estimateLabel(estimate)}
                title={!upstreamReady ? `Approve the ${names[upKind!].noun} first` : undefined}>{locked && <LockIcon />}Regenerate</Button>
              <Button onClick={save} disabled={!dirty || Boolean(busy)} busy={busyHere?.action === 'save'}>Save v{latestDoc!.version + 1}</Button>
            </>
          )}
          {primary()}
        </div>

        {doc && !viewingOld && locked && <div className="w-[720px] max-w-full -mt-3">{lockReason}</div>}
        {doc && !viewingOld && !locked && !upstreamReady && doc.status !== 'stale' && <p className="w-[720px] max-w-full -mt-3 text-12 text-fg-3">Regenerate needs an approved {names[upKind!].noun}; {upstream ? `v${upstream.version} is ${upstream.status}` : 'there is none yet'}.</p>}

        {confirmRegen && (
          <div className="banner w-[720px] max-w-full" role="alert">
            <AlertIcon className="i size-[18px] text-amber" />
            <p className="flex-1 text-13 text-fg-2"><span className="what">Regenerating replaces your unsaved edits.</span> Save them as v{latestDoc!.version + 1} first, or write a new version without them.</p>
            <Button variant="text" size="sm" onClick={() => setConfirmRegen(false)}>Keep editing</Button>
            <Button size="sm" onClick={regenerate} estimate={estimateLabel(estimate)}>Discard and regenerate</Button>
          </div>
        )}

        {busyHere?.action === 'generate' && (
          <div className="banner scan w-[720px] max-w-full" role="status" aria-live="polite">
            <StatusMarker tone="generating">{`Writing ${names[kind].noun} v${(latestDoc?.version ?? 0) + 1}`}</StatusMarker>
            <span className="text-12 text-fg-3 num ml-auto">{standInLabel} · {elapsed} elapsed · {estimateLabel(estimate)}</span>
          </div>
        )}

        {failureHere && (
          <div className="banner err w-[720px] max-w-full" role="alert">
            <CrossIcon className="i size-[18px] text-red-text" />
            <div className="flex-1 flex flex-col gap-0.5">
              <span className="what">{failureHere.title}</span>
              <span className="text-12 text-fg-3">{failureHere.detail} {doc ? `v${doc.version}${dirty ? ' and your edits are' : ' is'} unchanged.` : ''}</span>
            </div>
            <Button size="sm" disabled={Boolean(busy) || (Boolean(failureHere.estimate) && locked)} onClick={failureHere.retry} estimate={failureHere.estimate}>{failureHere.retryLabel}</Button>
          </div>
        )}

        {doc?.status === 'stale' && !viewingOld && upstream && (
          <div className="banner w-[720px] max-w-full" role="status">
            <span className="st stale" aria-hidden="true"><span className="d" /></span>
            <p className="flex-1 text-13 text-fg-2"><span className="text-amber font-medium">Source changed.</span> {names[upKind!].title} v{upstream.version} was {upstream.status === 'approved' ? 'approved' : 'edited'} after this version was written. v{doc.version} stays as it is; nothing regenerates on its own.{!upstreamReady && ` Approve ${names[upKind!].noun} v${upstream.version} to rewrite from it.`}</p>
            <Button size="sm" onClick={() => void generate(kind)} disabled={Boolean(busy) || !upstreamReady || locked} estimate={estimateLabel(estimate)}
              title={!upstreamReady ? `Approve ${names[upKind!].noun} v${upstream.version} first` : undefined}>Rewrite from v{upstream.version}</Button>
          </div>
        )}

        {doc && content ? (
          <article className="doc" aria-label={`${names[kind].title} v${doc.version}`}>
            {kind === 'bible' && <BibleDoc content={content as ContentOf<'bible'>} saved={doc.content as ContentOf<'bible'>} issues={shown} label={`Bible · from your logline · ${project.targetSeconds} s target`}
              onChange={(c) => setDrafts((d) => ({ ...d, [doc.id]: c }))} onTouch={(p) => setTouched((t) => new Set(t).add(p))} />}
            {kind === 'script' && <ScriptDoc content={content as ContentOf<'script'>} saved={doc.content as ContentOf<'script'>} issues={shown}
              label={`Episode 1 · ${(content as ContentOf<'script'>).targetSeconds} s target · from bible v${data.documents.find((d) => d.id === doc.sourceDocumentId)?.version ?? '?'}`}
              onChange={(c) => setDrafts((d) => ({ ...d, [doc.id]: c }))} onTouch={(p) => setTouched((t) => new Set(t).add(p))} />}
            {kind === 'shot_list' && <ShotListDoc content={content as ContentOf<'shot_list'>} saved={doc.content as ContentOf<'shot_list'>} issues={shown}
              label={`Episode 1 · from episode v${data.documents.find((d) => d.id === doc.sourceDocumentId)?.version ?? '?'}`}
              cast={bible?.content.characters ?? []} locations={bible?.content.locations ?? []}
              onChange={(c) => setDrafts((d) => ({ ...d, [doc.id]: c }))} onTouch={(p) => setTouched((t) => new Set(t).add(p))} />}
          </article>
        ) : busyHere?.action !== 'generate' && (
          <div className="w-[720px] max-w-full">
            <EmptyState title={`No ${names[kind].noun} yet`}>
              {upstreamReady ? (
                <>
                  <p className="text-fg-3 max-w-[460px] -mt-4">{kind === 'bible' ? <>The bible is written from your logline: <span className="serif text-fg-2">“{project.logline}”</span></> : `It is written from ${names[upKind!].noun} v${upstream!.version}, approved. You can edit every line before you approve it.`}</p>
                  <div className="flex flex-col gap-2 items-start">
                    <Button variant="primary" disabled={Boolean(busy) || locked} onClick={() => void generate(kind)} estimate={estimateLabel(estimate)}>{locked && <LockIcon />}Write {names[kind].noun}</Button>
                    {locked && lockReason}
                  </div>
                </>
              ) : (
                <>
                  <p className="text-fg-3 max-w-[460px] -mt-4">It is written from the approved {names[upKind!].noun}. {upstream ? `${names[upKind!].title} v${upstream.version} is ${upstream.status}.` : `There is no ${names[upKind!].noun} yet.`}</p>
                  <Button onClick={() => select(upKind!)}>Open {names[upKind!].noun}</Button>
                </>
              )}
            </EmptyState>
          </div>
        )}
      </main>

      <div className="flex-none bg-ink-1 border-l border-line max-[1279px]:hidden">
        <aside className="rail-sticky w-[var(--rail-context)] p-6 flex flex-col gap-6" aria-label="Continuity">{continuity}</aside>
      </div>
      <SideSheet open={continuityOpen} title="Continuity" onClose={() => setContinuityOpen(false)}><div className="flex flex-col gap-6">{continuity}</div></SideSheet>
    </div>
  );
}

function subItems(kind: DocumentKind, content: ContentOf<DocumentKind>) {
  if (kind === 'bible') {
    const b = content as ContentOf<'bible'>;
    return [
      { key: 'premise', label: 'premise' },
      { key: 'characters', label: 'characters', aside: <span>{b.characters.length}</span> },
      { key: 'locations', label: 'locations', aside: <span>{b.locations.length}</span> },
      { key: 'visual-rules', label: 'visual rules' },
      { key: 'promises', label: 'promises', aside: <span>{b.promises.length}</span> },
    ];
  }
  if (kind === 'script') {
    const s = content as ContentOf<'script'>;
    return [
      { key: 'hook', label: 'hook', aside: <Tag kind="hook" /> },
      { key: 'beats', label: 'beats', aside: <span>{s.beats.length}</span> },
      { key: 'cliffhanger', label: 'cliffhanger' },
    ];
  }
  const shots = (content as ContentOf<'shot_list'>).shots;
  return [{ key: 'shots', label: `${shots.length} shots`, aside: <span>{shots.reduce((sum, s) => sum + (Number(s.durationSeconds) || 0), 0).toFixed(1)} s</span> }];
}

function Continuity({ bible }: { bible?: BibleInput }) {
  if (!bible) return <p className="text-13 text-fg-3">Cast, locations, and promises appear here once the bible is written.</p>;
  return (
    <>
      <section className="ctx-group" aria-label="Cast">
        <h2 className="sec-h">Cast<span className="num">{bible.characters.length}</span></h2>
        {bible.characters.map((c, i) => (
          <div key={c.slug} className="flex gap-2.5 items-start">
            <Chip label={initials(c.name)} index={i} />
            <div className="flex flex-col min-w-0"><span className="text-13 font-medium">{c.name} <span className="text-fg-3 font-normal">{c.role}</span></span><span className="text-12 text-fg-3">{c.wardrobe}</span></div>
          </div>
        ))}
      </section>
      <section className="ctx-group" aria-label="Locations">
        <h2 className="sec-h">Locations<span className="num">{bible.locations.length}</span></h2>
        {bible.locations.map((l, i) => (
          <div key={l.slug} className="flex gap-2.5 items-start">
            <Chip label={`L${i + 1}`} />
            <div className="flex flex-col min-w-0"><span className="text-13">{l.name}</span><span className="text-12 text-fg-3">{l.description}</span></div>
          </div>
        ))}
      </section>
      {bible.promises.length > 0 && (
        <section className="ctx-group" aria-label="Promises to pay off">
          <h2 className="sec-h">Promises to pay off</h2>
          {bible.promises.map((p) => <p key={p} className="text-13 text-fg-2">{p}</p>)}
        </section>
      )}
      <section className="ctx-group" aria-label="Visual rules">
        <h2 className="sec-h">Visual rules</h2>
        <p className="text-13 leading-[19px] text-fg-2">9:16 · {bible.visualRules.lensLighting.join(' · ')}</p>
        {bible.continuityNotes.map((note) => <p key={note} className="text-13 leading-[19px] text-fg-2">{note}</p>)}
      </section>
    </>
  );
}
