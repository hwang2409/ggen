import { documentGenerationRequest } from '../data/workshop';
import { styleFingerprint } from '../../shared/style';
import { StyleActions } from './workshop/StyleActions';
import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { BibleInput, Document, DocumentKind, EpisodeSummary, EstimateResponse, Project, StalenessImpact } from '../../shared';
import { downstreamOf, shotListEdits, upstreamOf, type ContentOf, type JobState, type RunningJob, type WorkshopApi, type WorkshopData } from '../data/workshop';
import { approvedOf, latest } from '../../shared/progress';
import { Link, replaceUrl, useStagePath, useLeaveGuard, useSearchParam } from '../route';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { AlertIcon, ArrowRightIcon, CrossIcon, LockIcon } from '../ui/icons';
import { SideSheet } from '../ui/SideSheet';
import { StatusMarker } from '../ui/StatusMarker';
import { Chip, initials, Tag } from '../ui/Tag';
import { BibleDoc, fieldId, FirstSeconds, ScriptDoc, sectionId, ShotListDoc, shotRowId } from './workshop/editors';
import { blockedBy, chargeNote, estimateLabel, useElapsed, useFocusedShot, useWorkshopData } from './workshop/useWorkshop';
import { useMutations, type Mutation } from './workshop/useMutations';
import { clean, firstSeconds, validate, type Issues, type Jump } from './workshop/validate';
import { versionDiff } from './workshop/versionDiff';
import { hasImpact, ImpactSheet } from './workshop/impact';
import { usd } from '../ui/SpendMeter';
import { useOpenModeSwitch } from '../shell/ModeSwitch';
import { acceptEpisodeMemory } from '../data/api';
import { Previously, useEpisodeMemory } from './workshop/Previously';
import { clock } from '../ui/clock';

const kinds: DocumentKind[] = ['bible', 'script', 'shot_list'];
const names: Record<DocumentKind, { rail: string; title: string; noun: string }> = {
  bible: { rail: 'Guide', title: 'Series guide', noun: 'series guide' },
  script: { rail: 'Episode', title: 'Episode script', noun: 'episode script' },
  shot_list: { rail: 'Shots', title: 'Shot list', noun: 'shot list' },
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** Opens, scrolls to, and focuses one document field (a collapsed prompt section opens first). */
const reveal = (field: HTMLElement) => {
  field.closest('details')?.setAttribute('open', '');
  field.scrollIntoView?.({ block: 'center' });
  field.focus({ preventScroll: true });
};

type Props = { project: Project; episode: EpisodeSummary; episodeCount: number; api: WorkshopApi };

/** Story workshop: stage rail (bible, episode, shots), the selected paper document, continuity rail. */
export function WorkshopScreen({ project, api, episode, episodeCount }: Props) {
  const { load, retry, refresh, repricing } = useWorkshopData(api, project, episode.number);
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
  return <Workshop project={project} episode={episode} episodeCount={episodeCount} api={api} data={load.data} refresh={refresh} repricing={repricing} />;
}

type Busy = { action: 'generate' | 'save' | 'approve' | 'style'; kind: DocumentKind; startedAt: number };
type Failure = { kind: DocumentKind; title: string; detail: string; retry: () => void; retryLabel: string; estimate?: string };

function Workshop({ project, api, episode, episodeCount, data, refresh, repricing }: Props & { data: WorkshopData; refresh: () => Promise<WorkshopData>; repricing: string | null }) {
  const href = useStagePath(project.id);
  const previous = useEpisodeMemory(project.id, episode.number);
  const railName = (k: DocumentKind) => episodeCount < 2 ? names[k].rail
    : k === 'bible' ? 'Series guide' : `Episode ${episode.number} ${k === 'script' ? 'script' : 'shots'}`;
  const [acceptingMemory, setAcceptingMemory] = useState(false);
  const [memoryError, setMemoryError] = useState<string | null>(null);
  const acceptMemory = async () => {
    setAcceptingMemory(true);
    setMemoryError(null);
    try { await acceptEpisodeMemory(project.id, episode.number); }
    catch (error) { setMemoryError(error instanceof Error ? error.message : String(error)); }
    finally { setAcceptingMemory(false); }
  };
  const focusShot = useFocusedShot(data);
  const [showAll, setShowAll] = useState(false);
  // otherwise open on the first document still waiting for approval
  const guideRequested = useSearchParam('document') === 'bible';
  const [kind, setKind] = useState<DocumentKind>(() => (guideRequested ? 'bible' : focusShot ? 'shot_list' : kinds.find((k) => latest(data.documents, k)?.status !== 'approved') ?? 'shot_list'));
  const [viewing, setViewing] = useState<Partial<Record<DocumentKind, number>>>({});
  const [compareVersion, setCompareVersion] = useState<number | null>(null);
  // the version the user was viewing (rail button on wide screens, the version picker below 1280 px) gets focus back when they leave it
  const restoreFocus = useRef<HTMLButtonElement | null>(null);
  const versionPick = useRef<HTMLSelectElement | null>(null);
  const viewedOld = useRef<DocumentKind | null>(null);
  const [drafts, setDrafts] = useState<Record<string, ContentOf<DocumentKind>>>({});
  const [touched, setTouched] = useState<Set<string>>(new Set());
  const [attempted, setAttempted] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const [confirmRegen, setConfirmRegen] = useState(false);
  const [confirmChain, setConfirmChain] = useState(false);
  // the script a chained rewrite approved on the way, named on the shot list it went on to write
  const [chained, setChained] = useState<number | null>(null);
  const chainStay = useRef<HTMLButtonElement | null>(null);
  const [scrollTarget, setScrollTarget] = useState<string | null>(null);
  const [continuityOpen, setContinuityOpen] = useState(false);
  const [impactPreview, setImpactPreview] = useState<{ document: Document; content: ContentOf<DocumentKind>; impact: StalenessImpact; expectedApprovedId: string | null; thenShots?: boolean } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [jobState, setJobState] = useState<JobState>('queued');
  const [jobDocumentId, setJobDocumentId] = useState<string | null>(null);
  const mutation = useMutations<Busy>(refresh);
  const openModeSwitch = useOpenModeSwitch();
  const { approvalLocked, beginApproval, endApproval, confirmApproval } = mutation;
  const busy = mutation.pending.document ?? null;
  const elapsed = useElapsed(busy?.action === 'generate' ? busy.startedAt : undefined);

  useEffect(() => {
    if (!focusShot) return;
    const row = document.getElementById(shotRowId(focusShot.ordinal));
    row?.scrollIntoView?.({ block: 'start' });
    row?.focus({ preventScroll: true });
  }, [focusShot?.id]); // once per shot, not again on each refresh
  // after the shot focus above, so a jump to one field of a newly focused shot ends on that field
  useEffect(() => {
    if (!scrollTarget) return;
    const el = document.getElementById(scrollTarget);
    if (el?.matches('textarea, input')) reveal(el);
    else el?.scrollIntoView?.({ block: 'start' });
    setScrollTarget(null);
  }, [scrollTarget, kind, focusShot?.id]);

  const docsOf = (k: DocumentKind) => data.documents.filter((d) => d.kind === k).sort((a, b) => b.version - a.version);
  const latestDoc = latest(data.documents, kind);
  const doc = docsOf(kind).find((d) => d.version === viewing[kind]) ?? latestDoc;
  const viewingOld = Boolean(doc && latestDoc && doc.version !== latestDoc.version);
  const comparing = viewingOld && compareVersion === doc?.version;
  const upKind = upstreamOf[kind];
  const upstream = upKind ? latest(data.documents, upKind) : undefined;
  const upstreamReady = !upKind || upstream?.status === 'approved';
  const content = doc ? (drafts[doc.id] ?? doc.content) : undefined;
  const dirty = Boolean(doc && !same(content, doc.content));
  const allIssues: Issues = doc && content ? validate(kind, content) : {};
  const shown = attempted ? allIssues : Object.fromEntries(Object.entries(allIssues).filter(([path]) => touched.has(path)));
  const issueCount = Object.keys(allIssues).length;
  const estimate = data.estimates.documents[kind];
  // the server's refusal, shown when the upstream hint below does not already explain it; prices from before a mode switch lock too
  const lock = repricing ?? (upstreamReady ? blockedBy(estimate) : null);
  const repairNeeded = estimate.repairNeeded === true;
  const priceLabel = repricing ? undefined : estimateLabel(estimate);
  const approvedBible = approvedOf(data.documents, 'bible');
  const bible = approvedBible ?? (latest(data.documents, 'bible') as Extract<Document, { kind: 'bible' }> | undefined);
  const comparison = comparing && doc && latestDoc ? versionDiff(doc.content, latestDoc.content, bible?.content) : { changed: [], unchanged: [] };
  const styleChanged = Boolean(approvedBible && doc?.kind === 'bible' && content &&
    styleFingerprint((content as BibleInput).visualRules) !== styleFingerprint(approvedBible.content.visualRules));
  const impactId = styleChanged && !dirty ? doc?.id : undefined;
  const [impact, setImpact] = useState<{ id: string; plan?: Awaited<ReturnType<WorkshopApi['documentImpact']>> }>();
  const [impactRetry, setImpactRetry] = useState(0);
  const projectId = project.id;
  useEffect(() => {
    if (!impactId) return;
    let current = true;
    api.documentImpact(projectId, impactId).then(
      (plan) => { if (current) setImpact({ id: impactId, plan }); },
      () => { if (current) setImpact({ id: impactId }); },
    );
    return () => { current = false; };
  }, [api, projectId, impactId, impactRetry]);
  const currentImpact = impact?.id === impactId ? impact : undefined;
  const unsaved = data.documents.filter((d) => drafts[d.id] && !same(drafts[d.id], d.content)).map((d) => `${names[d.kind].noun} v${d.version}`);
  useLeaveGuard(unsaved.length ? `Leave without saving your edits to the ${unsaved.join(' and ')}? They are not stored anywhere yet.` : null);

  const select = (k: DocumentKind, section?: string) => {
    // the outline leaves the one-shot view for the whole document
    if (focusShot || guideRequested) replaceUrl(href('story'));
    setKind(k);
    setConfirmRegen(false);
    setChained(null);
    setAttempted(false);
    setTouched(new Set());
    if (section) setScrollTarget(sectionId(section));
  };
  const resetEdits = (k: DocumentKind, id: string | undefined) => {
    setDrafts((all) => Object.fromEntries(Object.entries(all).filter(([key]) => key !== id)));
    setViewing((v) => ({ ...v, [k]: undefined }));
    setCompareVersion(null);
    setAttempted(false);
    setTouched(new Set());
  };
  const checkValid = () => {
    if (!issueCount) return true;
    flushSync(() => setAttempted(true)); // a collapsed shot with an issue opens before its field is focused
    const first = document.getElementById(fieldId(Object.keys(allIssues)[0]));
    if (first) reveal(first);
    return false;
  };
  /** A checkpoint line opens its document at the field; a shot hidden by the one-shot view becomes the focused shot. */
  const jump = ({ kind: k, path }: Jump) => {
    if (k !== kind) select(k);
    const ordinal = k === kind && focusShot && !showAll ? (content as ContentOf<'shot_list'>).shots[Number(path.split('.')[1])]?.ordinal : undefined;
    if (ordinal !== undefined && ordinal !== focusShot?.ordinal) {
      const shot = data.shots.find((s) => s.ordinal === ordinal);
      if (shot) replaceUrl(href('story', shot.id));
      else setShowAll(true);
    }
    setScrollTarget(fieldId(path));
  };
  // the checkpoint reads the current drafts on every render, so an edit, save, or regeneration shows at once
  const now = (k: DocumentKind) => {
    if (k === kind) return content;
    const d = latest(data.documents, k);
    return d && (drafts[d.id] ?? d.content);
  };
  const checkpoint = doc && content && kind !== 'bible' ? firstSeconds(kind, {
    bible: now('bible') as ContentOf<'bible'> | undefined, script: now('script') as ContentOf<'script'> | undefined, shotList: now('shot_list') as ContentOf<'shot_list'> | undefined,
  }) : null;
  /** Every document write goes through `mutation`, one at a time; a failed write keeps the draft and says nothing changed. */
  const write = <T,>(tag: Omit<Busy, 'startedAt'>, writing: Mutation<T>, startedAt = Date.now()) => {
    setFailure(null);
    setConfirmRegen(false);
    return mutation.run('document', { ...tag, startedAt }, writing);
  };

  /** Queues one job (or follows `job`, already running after a reload) and waits for the server to write the version. */
  const generate = async (k: DocumentKind, price: EstimateResponse = data.estimates.documents[k], job?: RunningJob, repair = false) => {
    if (!job && Boolean(price.repairNeeded) !== repair) return { status: 'busy' } as const;
    const current = latest(data.documents, k);
    let queued = Boolean(job);
    setJobState(job?.state ?? 'queued');
    setJobDocumentId(job?.documentId ?? null);
    const out = await write({ action: 'generate', kind: k }, {
      write: async () => {
        const jobId = job?.id ?? await api.generate(project.id, { ...documentGenerationRequest(k, episode.number), ...(repair ? { repair: true } : {}) });
        queued = true;
        const written = await api.waitForJob(jobId, (state, outputId) => {
          setJobState(state);
          if (outputId) setJobDocumentId(outputId);
        });
        setJobDocumentId(written?.documentId ?? null);
        return written;
      },
      committed: () => resetEdits(k, current?.id),
      written: (saved) => `${names[k].title}${saved?.version === undefined ? '' : ` v${saved.version}`} was written`,
    }, job?.startedAt);
    if (out.status === 'failed') {
      if (queued && price.provider === 'fal') await refresh().catch(() => undefined);
      setFailure({ kind: k, title: `The ${names[k].noun} was not written.`, detail: `${out.error}. ${chargeNote(queued ? price.maxReservationUsdMicros : 0)}`,
        retry: () => void generate(k), retryLabel: 'Try again', estimate: estimateLabel(price) });
    }
    return out;
  };

  // a document job still running from before a reload: show it and follow it to the end, without queuing another
  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current) return;
    resumed.current = true;
    const job = data.jobs.find((j) => j.kind !== 'character_ref');
    // a new free project has one thing to do, and it costs $0: start writing its guide instead of asking for a click
    const guide = data.estimates.documents.bible;
    if (!job && data.documents.length === 0 && guide.provider === 'mock' && !blockedBy(guide)) void generate('bible', guide);
    if (!job) return;
    const k = job.kind as DocumentKind;
    setKind(k);
    void generate(k, data.estimates.documents[k], job);
  });

  const restyle = async (seed: Project['styleSeed']) => {
    const out = await write({ action: 'style', kind: 'bible' }, {
      write: async () => {
        const result = await api.createStyleDraft(project.id, seed);
        if ('jobId' in result) await api.waitForJob(result.jobId);
      },
      committed: () => resetEdits('bible', doc?.id),
      written: () => 'A style draft was saved',
    });
    if (out.status === 'failed') setFailure({ kind: 'bible', title: 'The style draft was not saved.', detail: out.error, retry: () => void restyle(seed), retryLabel: 'Try again' });
  };

  const saveAs = (k: DocumentKind, from: Document, edited: ContentOf<DocumentKind>, action: Busy['action']) => write({ action, kind: k }, {
    write: () => api.saveDocument(project.id, { kind: k, content: clean(k, edited), sourceDocumentId: k === 'bible' ? from.id : from.sourceDocumentId } as Parameters<WorkshopApi['saveDocument']>[1], episode.id),
    committed: () => resetEdits(k, from.id),
    written: (saved) => `Saved as v${saved.version}`,
  });

  const save = async () => {
    if (!doc || !content || !checkValid()) return;
    const out = await saveAs(kind, doc, content, 'save');
    if (out.status === 'failed') setFailure({ kind, title: `${names[kind].title} was not saved.`, detail: `${out.error}.`, retry: () => void save(), retryLabel: 'Try again' });
  };

  const approve = async () => {
    if (!doc || !content || !checkValid() || !beginApproval()) return;
    const candidate = clean(kind, content) as ContentOf<DocumentKind>;
    // the preview is planned against this approved version; the write refuses (409) if it changed meanwhile
    const expectedApprovedId = approvedOf(data.documents, kind)?.id ?? null;
    setPreviewing(true);
    try {
      // a saved document is planned by id; only unsaved edits travel as the candidate
      const impact = await api.documentImpact(project.id, doc.id, dirty ? candidate : undefined);
      if (hasImpact(impact)) setImpactPreview({ document: doc, content: candidate, impact, expectedApprovedId });
      else if (!dirty) { await approveVersion(doc, false, expectedApprovedId); endApproval(); }
      else {
        const saved = await saveAs(kind, doc, candidate, 'approve');
        if (saved.status === 'failed') { setFailure({ kind, title: `${names[kind].title} was not approved.`, detail: `${saved.error}.`, retry: () => void approve(), retryLabel: 'Try again' }); endApproval(); }
        else if (saved.status === 'written') { await approveVersion(saved.result, true, expectedApprovedId); endApproval(); }
      }
    } catch (error) {
      setFailure({ kind, title: `${names[kind].title} was not approved: its impact could not be checked.`, detail: `${error instanceof Error ? error.message : 'The impact could not be read'}. Nothing was written.`, retry: () => void approve(), retryLabel: 'Try again' });
      endApproval();
    } finally { setPreviewing(false); }
  };

  // a retry offered after a refresh must preview the refreshed data, not the closure it was made in
  const approveLatest = useRef(approve);
  approveLatest.current = approve;

  const cancelImpact = () => { setImpactPreview(null); endApproval(); };
  const confirmImpact = () => {
    if (!impactPreview) return;
    const { document: target, content: candidate, expectedApprovedId, thenShots } = impactPreview;
    return confirmApproval(async () => {
      try {
        if (same(candidate, target.content)) {
          const approved = await approveVersion(target, false, expectedApprovedId);
          // a chained rewrite that stopped on this sheet goes on to the shot list once the script is approved
          if (approved && thenShots) await rewriteShots(approved, target.version);
          return;
        }
        const saved = await saveAs(kind, target, candidate, 'approve');
        if (saved.status === 'failed') setFailure({ kind, title: `${names[kind].title} was not approved.`, detail: `${saved.error}.`, retry: () => void approve(), retryLabel: 'Try again' });
        if (saved.status === 'written') await approveVersion(saved.result, true, expectedApprovedId);
      } finally { setImpactPreview(null); }
    });
  };

  const approveVersion = async (target: Document, savedNow: boolean, expectedApprovedId: string | null) => {
    const k = target.kind;
    const out = await write({ action: 'approve', kind: k }, {
      write: () => api.setDocumentStatus(target.id, 'approved', expectedApprovedId),
      written: () => `${names[k].title} v${target.version} was approved`,
    });
    if (out.status === 'failed' && out.error.includes('approval changed')) {
      await refresh().catch(() => undefined);
      return setFailure({ kind: k, title: `${savedNow ? `Saved as v${target.version}, but not` : `${names[k].title} was not`} approved: it changed elsewhere meanwhile.`,
        detail: 'The impact you confirmed is out of date. Approve again to see the new impact.', retry: () => void approveLatest.current(), retryLabel: 'Approve again' });
    }
    if (out.status === 'failed') {
      return setFailure({ kind: k, title: savedNow ? `Saved as v${target.version}, but not approved.` : `${names[k].title} was not approved.`,
        detail: `${out.error}.`, retry: () => void approveVersion(target, savedNow, expectedApprovedId), retryLabel: savedNow ? `Approve v${target.version}` : 'Try again' });
    }
    const next = downstreamOf[k];
    const price = next && out.status === 'written' && out.data?.estimates.documents[next];
    // only a $0 mock write follows the approval on its own; a paid one waits for its own priced click
    if (out.status === 'written' && out.data && next && price && !latest(out.data.documents, next) && price.provider === 'mock' && !blockedBy(price)) {
      select(next);
      await generate(next, price);
    }
    return out.status === 'written' ? out.data : null;
  };

  /**
   * "Rewrite script and shots" after a guide change, one click: the script job, then its approval, then the shot list. The shot list
   * is priced by the server again after that approval (the price before was an estimate from the old script) and is not queued when
   * that estimate is refused or would pass the cap; the server still checks the cap and reserves when it queues.
   */
  const rewriteScriptAndShots = async () => {
    setConfirmChain(false);
    const written = await generate('script');
    if (written.status !== 'written' || !written.data) return;
    const script = latest(written.data.documents, 'script');
    if (!script || !beginApproval()) return;
    const expectedApprovedId = approvedOf(written.data.documents, 'script')?.id ?? null;
    let approved: WorkshopData | null = null;
    try {
      const impact = await api.documentImpact(project.id, script.id);
      // the guide's approval marked only the work it reached stale; the rest is shown and confirmed as usual, and the confirm goes on to the shots
      if (hasImpact(impact)) return setImpactPreview({ document: script, content: script.content, impact, expectedApprovedId, thenShots: true });
      approved = (await approveVersion(script, false, expectedApprovedId)) || null;
      endApproval();
    } catch (error) {
      endApproval();
      return setFailure({ kind: 'script', title: `Script v${script.version} was written but not approved: its impact could not be checked.`, detail: `${error instanceof Error ? error.message : 'The impact could not be read'}. The shot list was not rewritten.`, retry: () => void approveLatest.current(), retryLabel: 'Approve script' });
    }
    if (approved) await rewriteShots(approved, script.version);
  };

  /** The chain's second half, after the new script is approved: the shot list, priced again by the server. */
  const rewriteShots = async (approved: WorkshopData, scriptVersion: number) => {
    const price = approved.estimates.documents.shot_list;
    select('shot_list');
    const refusal = blockedBy(price);
    if (refusal) {
      return setFailure({ kind: 'shot_list', title: 'The shot list was not rewritten.', detail: `Script v${scriptVersion} is written and approved. The shot list was priced again and refused: ${refusal}. Nothing was queued or charged.`,
        retry: () => void generate('shot_list'), retryLabel: 'Try again', estimate: estimateLabel(price) });
    }
    setChained(scriptVersion);
    await generate('shot_list', price);
  };

  const regenerate = () => {
    if (dirty && !confirmRegen) return setConfirmRegen(true);
    void generate(kind);
  };

  const free = project.providerMode === 'mock';
  // a stale script with a shot list under it rewrites both in one click; paid, the shot list part is the server's estimate from the old script
  const chainable = kind === 'script' && Boolean(latest(data.documents, 'shot_list'));
  const shotListPart = data.estimates.writing?.byKind.shot_list;
  const chainPaid = estimate.provider === 'fal' && estimate.calls > 0 && shotListPart !== undefined ? usd(estimate.maxReservationUsdMicros + shotListPart) : null;
  // the user's own shot list edits the chain would replace: it asks first, and runs in one click when there are none
  const edits = chainable ? shotListEdits(data.documents, data.writerDocumentIds) : null;
  const chain = !chainable ? null : repricing ? { price: undefined, paid: null } : estimate.provider === 'mock' ? { price: '$0 · free', paid: null } : { price: chainPaid ? `about ${chainPaid}` : undefined, paid: chainPaid };
  // a paid project keeps the label on each document the free preview wrote, until AI rewrites that kind
  const placeholder = Boolean(doc && !viewingOld && (free || data.writtenBy[kind] === 'mock'));
  // a stale document's banner carries the one rewrite action; the toolbar does not repeat it
  const staleBanner = Boolean(doc?.status === 'stale' && !viewingOld && upstream);
  const lockReason = <p className="text-12 text-fg-3 inline-flex items-center gap-1.5"><LockIcon className="i size-3.5" />{repricing ?? `The server will not queue this: ${lock}.`}</p>;
  const busyHere = busy?.kind === kind ? busy : null;
  const generationReady = busyHere?.action === 'generate' && doc?.id === jobDocumentId;
  const failureHere = !repairNeeded && failure?.kind === kind ? failure : null;
  const next = downstreamOf[kind];
  const nextMissing = next && !latest(data.documents, next);

  const primary = () => {
    if (!doc || !latestDoc) return null;
    if (viewingOld) return <Button variant="primary" busy={busyHere?.action === 'save'} disabled={Boolean(busy) || approvalLocked} onClick={() => void save()}>Restore this version</Button>;
    if (doc.status === 'approved' && !dirty) {
      if (next) return <Button variant="primary" onClick={() => select(next)}>Open {names[next].noun}<ArrowRightIcon /></Button>;
      // with every reference approved and current there is nothing to do on cast: the next step is the board
      const castReady = data.characters.length > 0 && data.characters.every((c) => c.approvedAssetId !== null && c.staleAt === null
        && data.references.find((r) => r.id === c.approvedAssetId)?.staleAt === null);
      return castReady ? <Link href={href('board')} className="btn primary no-underline">Production board<ArrowRightIcon /></Link>
        : <Link href={href('cast')} className="btn primary no-underline">Cast references<ArrowRightIcon /></Link>;
    }
    const nextPrice = next ? data.estimates.documents[next] : undefined;
    const writes = nextMissing && nextPrice?.provider === 'mock' && !repricing;
    const label = doc.status === 'stale' && !dirty ? `Keep v${doc.version} and approve` : writes ? `Approve & write ${names[next!].noun}` : `Approve ${names[kind].noun}`;
    return <Button variant="primary" busy={busyHere?.action === 'approve'} disabled={Boolean(busy) || approvalLocked || previewing || Boolean(impactPreview) || (styleChanged && (dirty || !currentImpact?.plan))} onClick={() => void approve()} estimate={writes ? estimateLabel(nextPrice) : undefined}>{label}</Button>;
  };

  useEffect(() => {
    if (!viewingOld && viewedOld.current === kind) (window.matchMedia?.('(max-width: 1279px)').matches ? versionPick.current : restoreFocus.current)?.focus();
    viewedOld.current = viewingOld ? kind : null;
  }, [viewingOld, kind]);
  const view = (version: number | undefined) => { setCompareVersion(null); setViewing((v) => ({ ...v, [kind]: version === latestDoc?.version ? undefined : version })); };

  /** The newer version whose approval replaced this approved one, if one did. */
  const replacedBy = (d: Document) => (d.status === 'approved' || !d.approvedAt ? undefined
    : docsOf(d.kind).filter((o) => o.approvedAt && o.approvedAt > d.approvedAt!).sort((a, b) => a.approvedAt!.localeCompare(b.approvedAt!))[0]);
  /** "approved, replaced by v2" for an old approved version, else its status; the time is when it was approved, if it was. */
  const statusText = (d: Document) => { const next = replacedBy(d); return next ? `approved, replaced by v${next.version}` : d.status; };
  const statusTime = (d: Document) => clock(d.approvedAt && (d.status === 'approved' || replacedBy(d)) ? d.approvedAt : d.updatedAt);
  const status = (d: Document | undefined) => {
    if (!d) return <StatusMarker tone="draft">not written</StatusMarker>;
    return <StatusMarker tone={d.status}>{d.status === 'approved' ? `v${d.version} approved` : `v${d.version} ${d.status}`}</StatusMarker>;
  };
  const versionMeta = (d: Document) => {
    const up = upstreamOf[d.kind];
    const from = up ? data.documents.find((u) => u.id === d.sourceDocumentId) : undefined;
    return `${statusText(d)} · ${up ? `from ${names[up].noun} v${from?.version ?? '?'}` : 'from your logline'} · ${statusTime(d)}`;
  };

  /** Why a version is stale: only an approval marks work stale, so the nearest version above it approved after it was written. */
  const staleCause = (d: Document) => {
    for (let up = upstreamOf[d.kind]; up; up = upstreamOf[up]) {
      const approved = approvedOf(data.documents, up);
      if (approved?.approvedAt && approved.approvedAt > d.createdAt) return { kind: up, version: approved.version };
    }
    return null;
  };
  const cause = doc?.status === 'stale' ? staleCause(doc) : null;

  const continuity = <>
    {episode.number > 1 && <Previously data={previous} bible={bible?.content} />}
    <Continuity bible={bible?.content} />
  </>;

  return (
    <div className="workshop flex flex-1 min-h-0 items-stretch">
      <div className="workshop-mobile-nav">
        <label htmlFor="workshop-document">Document</label>
        <select id="workshop-document" value={kind} onChange={(event) => select(event.target.value as DocumentKind)}>
          {kinds.map((k) => <option key={k} value={k}>{episodeCount >= 2 ? railName(k) : names[k].title}</option>)}
        </select>
      </div>
      <div className="flex-none bg-ink-1 border-r border-line">
      <nav className="rail rail-sticky !border-0 !gap-6 max-[1279px]:!w-32 max-[1279px]:!px-2" aria-label="Story outline">
        {kinds.map((k) => {
          const d = latest(data.documents, k);
          const c = d && (drafts[d.id] ?? d.content);
          const up = upstreamOf[k] && latest(data.documents, upstreamOf[k]!);
          return (
            <div key={k} className="flex flex-col gap-1">
              <button type="button" className="rail-item" aria-current={k === kind} onClick={() => select(k)}>
                <span>{railName(k)}</span>
                <span className="max-[1279px]:[&_.st]:text-[0px] max-[1279px]:[&_.st]:gap-0">{status(d)}</span>
              </button>
              {d?.status === 'stale' && up && (() => {
                const why = staleCause(d);
                return <p className="text-12 text-amber px-2.5 max-[1279px]:hidden">source changed{why && ` — ${names[why.kind].rail.toLowerCase()} v${why.version} approved`}</p>;
              })()}
              {c && <div className="flex flex-col max-[1279px]:hidden">{subItems(k, c).map((item) => (
                <button key={item.key} type="button" className="rail-sub" onClick={() => select(k, item.key)}><span>{item.label}</span>{item.aside}</button>
              ))}</div>}
            </div>
          );
        })}
        {docsOf(kind).length > 0 && (
          <div className="mt-auto pt-4 border-t border-line flex flex-col gap-1 max-[1279px]:hidden">
            <h2 className="text-12 text-fg-3 font-medium">{railName(kind)} versions</h2>
            {docsOf(kind).map((d) => (
              <button key={d.id} type="button" className="rail-sub !px-0 !text-12" aria-current={d.version === doc?.version}
                ref={d.version === doc?.version && d.version !== latestDoc?.version ? (element) => { if (element) restoreFocus.current = element; } : undefined}
                onClick={() => view(d.version)}>
                <span className={d.version === doc?.version ? 'text-fg' : undefined}>v{d.version} · {statusText(d)}</span><span className="num">{statusTime(d)}</span>
              </button>
            ))}
          </div>
        )}
      </nav>
      </div>

      <main className="flex-1 min-w-0 px-8 pt-6 pb-12 flex flex-col items-center gap-6">
        <div className="workshop-toolbar w-[720px] max-w-full flex items-center gap-4 flex-wrap">
          <div className="flex flex-col mr-auto min-w-0">
            <h1 className="text-14 font-medium">{names[kind].title}</h1>
            <span className="text-12 text-fg-3 num">
              {!doc ? 'not written yet' : viewingOld ? `viewing v${doc.version} · v${latestDoc!.version} is the latest` : `v${doc.version} · ${doc.status}${dirty ? ' · unsaved edits' : ''}`}
              {attempted && issueCount > 0 && <span className="text-red-text"> · {issueCount === 1 ? '1 field needs' : `${issueCount} fields need`} fixing</span>}
            </span>
          </div>
          <Button className="min-[1280px]:hidden" size="sm" onClick={() => setContinuityOpen(true)}>Continuity</Button>
          {doc && docsOf(kind).length > 1 && (
            <select ref={versionPick} className="version-pick min-[1280px]:hidden" aria-label={`${names[kind].title} version`} value={doc.version} onChange={(event) => view(Number(event.target.value))}>
              {docsOf(kind).map((d) => <option key={d.id} value={d.version}>v{d.version} · {statusText(d)}{d === latestDoc ? ' · latest' : ''}</option>)}
            </select>
          )}
          {doc && viewingOld && <Button variant="text" onClick={() => view(undefined)}>Back to v{latestDoc!.version}</Button>}
          <div className="workshop-actions">
            {primary()}
            {doc && !viewingOld && (
              <>
                <Button onClick={() => void save()} disabled={!dirty || Boolean(busy) || approvalLocked} busy={busyHere?.action === 'save'}>Save v{latestDoc!.version + 1}</Button>
                {!repairNeeded && !staleBanner && !(placeholder && !free) && <Button variant="text" onClick={regenerate} disabled={Boolean(busy) || approvalLocked || !upstreamReady || Boolean(lock)} estimate={priceLabel}
                  title={!upstreamReady ? `Approve the ${names[upKind!].noun} first` : undefined}>{lock && <LockIcon />}Regenerate</Button>}
              </>
            )}
          </div>
        </div>

        {kind === 'bible' && episodeCount >= 2 && <p className="w-[720px] max-w-full text-13 text-fg-2">Editing the series guide affects all {episodeCount} episodes.</p>}
        {episode.continuityChanged && <div className="banner w-[720px] max-w-full flex-wrap" role="note" aria-label="Continuity changed">
          <p className="basis-full text-13 text-fg-2">This script was written before an earlier episode changed.</p>
          <Button size="sm" estimate={estimateLabel(data.estimates.documents.script)} disabled={Boolean(busy || approvalLocked || acceptingMemory || repricing || !approvedBible || blockedBy(data.estimates.documents.script))}
            onClick={() => {
              const script = latest(data.documents, 'script');
              select('script');
              setViewing((values) => ({ ...values, script: undefined }));
              if (script && drafts[script.id] && !same(drafts[script.id], script.content)) setConfirmRegen(true);
              else void generate('script');
            }}>Rewrite script</Button>
          <Button size="sm" busy={acceptingMemory} disabled={Boolean(busy || approvalLocked)} onClick={() => void acceptMemory()}>Keep as is</Button>
          {memoryError && <p className="basis-full text-13 text-red-text" role="alert">Could not accept continuity. {memoryError}</p>}
        </div>}

        {placeholder && (
          <div className="banner w-[720px] max-w-full max-[699px]:flex-wrap max-[699px]:gap-y-3" role="note" aria-label="Placeholder story">
            <p className="flex-1 text-13 text-fg-2 max-[699px]:basis-full"><span className="what">Placeholder story,</span> written without AI, for trying the workflow. {free ? 'Use AI writing for a real script.' : 'This project now uses paid AI: rewrite it for a real script.'}</p>
            {free ? <Button size="sm" onClick={openModeSwitch} estimate={data.estimates.writing ? `about ${usd(data.estimates.writing.maxReservationUsdMicros)} per episode` : undefined}>Switch to AI writing</Button>
              : !repairNeeded && !staleBanner && <Button size="sm" onClick={regenerate} disabled={Boolean(busy) || approvalLocked || !upstreamReady || Boolean(lock)} estimate={priceLabel}
                title={!upstreamReady ? `Approve the ${names[upKind!].noun} first` : undefined}>{lock && <LockIcon />}Rewrite with AI</Button>}
          </div>
        )}

        {doc && viewingOld && latestDoc && (
          <section className="w-[720px] max-w-full border border-line bg-ink-1 p-4 flex flex-col gap-4" aria-label={`Version v${doc.version}`}>
            <div className="flex items-center gap-3 flex-wrap">
              <div className="mr-auto min-w-0"><h2 className="text-13 font-medium">Viewing v{doc.version}</h2><p className="text-12 text-fg-3">{versionMeta(doc)}</p></div>
              <Button size="sm" aria-pressed={comparing} onClick={() => setCompareVersion(comparing ? null : doc.version)}>{comparing ? 'Hide comparison' : 'Compare with latest'}</Button>
            </div>
            {comparing && (comparison.changed.length === 0
              ? <p className="text-13 text-fg-2">No changes: v{doc.version} and v{latestDoc.version} have the same content.</p>
              : <>
                {/* each version is named once, over its column; on one column each cell keeps a short name */}
                <div className="grid grid-cols-2 gap-px max-[639px]:hidden" aria-hidden="true">
                  <p className="text-12 text-fg-3 px-3">v{doc.version} · {versionMeta(doc)}</p>
                  <p className="text-12 text-fg-3 px-3">v{latestDoc.version} latest · {versionMeta(latestDoc)}</p>
                </div>
                <ul className="flex flex-col gap-3" aria-label={`Changes from v${doc.version} to v${latestDoc.version}`}>
                  {comparison.changed.map((row) => (
                    <li key={row.label} className="flex flex-col gap-1.5">
                      <h3 className="text-12 font-medium text-fg-2">{row.label}</h3>
                      <div className="grid grid-cols-2 max-[639px]:grid-cols-1 gap-px bg-line border border-line">
                        <div className="bg-ink-1 px-3 py-2.5 min-w-0"><p className="text-12 text-fg-3 mb-1 min-[640px]:sr-only">v{doc.version}</p><p className="text-13 text-fg-3 whitespace-pre-wrap break-words">{row.before}</p></div>
                        <div className="bg-ink-1 px-3 py-2.5 min-w-0"><p className="text-12 text-fg-3 mb-1 min-[640px]:sr-only">v{latestDoc.version} latest</p><p className="text-13 text-fg whitespace-pre-wrap break-words">{row.after}</p></div>
                      </div>
                    </li>
                  ))}
                </ul>
                {comparison.unchanged.length > 0 && (
                  <details className="text-12 text-fg-3">
                    <summary className="cursor-pointer min-h-11 py-3.5">{comparison.unchanged.length} unchanged {comparison.unchanged.length === 1 ? 'field' : 'fields'}</summary>
                    <dl className="flex flex-col gap-2 pt-1">{comparison.unchanged.map((row) => <div key={row.label}><dt className="text-fg-2">{row.label}</dt><dd className="whitespace-pre-wrap break-words">{row.after}</dd></div>)}</dl>
                  </details>
                )}
              </>)}
            <p className="text-12 text-fg-3">Restore this version copies v{doc.version} into a new version. Every version stays.</p>
          </section>
        )}

        {doc && !viewingOld && styleChanged && <div className="w-[720px] max-w-full border border-line rounded-sm px-4 py-3 text-13 text-fg-2" aria-live="polite">
          <strong>Before you approve</strong>
          {dirty ? <p>Save your edits to preview what needs regenerating.</p> : currentImpact?.plan ? (() => {
            const { assets, documents } = currentImpact.plan.stale;
            return <p>Will mark stale: {assets.character_ref.count} references, {assets.keyframe.count} keyframes, {assets.clip.count} clips, {assets.episode.count} episodes{documents.count ? ` and ${documents.count} story documents` : ''}.</p>;
          })() : currentImpact ? <p>Impact could not load. <button type="button" className="underline" onClick={() => { setImpact(undefined); setImpactRetry((n) => n + 1); }}>Retry preview</button></p> : <p>Loading impact preview…</p>}
        </div>}
        {doc && !viewingOld && lock && <div className="w-[720px] max-w-full -mt-3">{lockReason}</div>}
        {doc && !viewingOld && !upstreamReady && doc.status !== 'stale' && <p className="w-[720px] max-w-full -mt-3 text-12 text-fg-3">Regenerate needs an approved {names[upKind!].noun}; {upstream ? `v${upstream.version} is ${upstream.status}` : 'there is none yet'}.</p>}

        {confirmRegen && (
          <div className="banner w-[720px] max-w-full" role="alert">
            <AlertIcon className="i size-[18px] text-amber" />
            <p className="flex-1 text-13 text-fg-2"><span className="what">Regenerating replaces your unsaved edits.</span> Save them as v{latestDoc!.version + 1} first, or write a new version without them.</p>
            <Button variant="text" size="sm" onClick={() => setConfirmRegen(false)}>Keep editing</Button>
            <Button size="sm" onClick={regenerate} disabled={Boolean(lock)} estimate={priceLabel}>Discard and regenerate</Button>
          </div>
        )}

        {busyHere?.action === 'generate' && !generationReady && (
          <div className="banner scan w-[720px] max-w-full" role="status" aria-live="polite">
            <StatusMarker tone="generating">{`Writing ${names[kind].noun} v${(latestDoc?.version ?? 0) + 1}`}</StatusMarker>
            <span className="text-12 text-fg-3 num ml-auto">{[jobState, `${elapsed} elapsed`, priceLabel].filter(Boolean).join(' · ')}</span>
          </div>
        )}

        {mutation.refreshAlert('w-[720px] max-w-full')}

        {repairNeeded && (
          <div className="banner err w-[720px] max-w-full" role="alert">
            <CrossIcon className="i size-[18px] text-red-text" />
            <div className="flex-1 flex flex-col gap-0.5">
              <span className="what">Schema repair needed</span>
              <span className="text-12 text-fg-3">The retry returned invalid JSON. Repair that output in one separately priced call.</span>
            </div>
            <Button size="sm" disabled={Boolean(busy) || approvalLocked || Boolean(lock)} onClick={() => void generate(kind, estimate, undefined, true)} estimate={priceLabel}>Run schema repair</Button>
          </div>
        )}

        {failureHere && (
          <div className="banner err w-[720px] max-w-full" role="alert">
            <CrossIcon className="i size-[18px] text-red-text" />
            <div className="flex-1 flex flex-col gap-0.5">
              <span className="what">{failureHere.title}</span>
              <span className="text-12 text-fg-3">{failureHere.detail} {doc ? `v${doc.version}${dirty ? ' and your edits are' : ' is'} unchanged.` : ''}</span>
            </div>
            <Button size="sm" disabled={Boolean(busy) || approvalLocked || (Boolean(failureHere.estimate) && Boolean(lock))} onClick={failureHere.retry} estimate={failureHere.estimate}>{failureHere.retryLabel}</Button>
          </div>
        )}

        {chained !== null && kind === 'shot_list' && (
          <div className="banner w-[720px] max-w-full max-[699px]:flex-wrap max-[699px]:gap-y-3" role="status">
            <p className="flex-1 text-13 text-fg-2"><span className="what">Script v{chained} was written and approved on the way,</span> so these shots are written from it.</p>
            <Button size="sm" onClick={() => select('script')}>Open script v{chained}</Button>
          </div>
        )}

        {staleBanner && doc && upstream && (
          <div className="banner w-[720px] max-w-full max-[699px]:flex-wrap max-[699px]:gap-y-3" role="status">
            <span className="st stale" aria-hidden="true"><span className="d" /></span>
            <p className="flex-1 text-13 text-fg-2"><span className="text-amber font-medium">Source changed.</span> {cause ? `${names[cause.kind].title} v${cause.version} was approved after this version was written.` : `The ${names[upKind!].noun} changed after this version was written.`} v{doc.version} stays as it is; nothing regenerates on its own.{!upstreamReady && ` Approve ${names[upKind!].noun} v${upstream.version} to rewrite from it.`}</p>
            {chain ? (
              <div className="flex flex-col items-end gap-1 max-[699px]:items-start max-[699px]:basis-full">
                <Button size="sm" onClick={() => (edits ? setConfirmChain(true) : void rewriteScriptAndShots())} disabled={Boolean(busy) || approvalLocked || !upstreamReady || Boolean(lock) || !chain.price} estimate={chain.price}
                  title={!upstreamReady ? `Approve ${names[upKind!].noun} v${upstream.version} first` : undefined}>Rewrite script and shots from guide v{upstream.version}</Button>
                <Button variant="text" size="sm" onClick={() => void generate(kind)} disabled={Boolean(busy) || approvalLocked || !upstreamReady || Boolean(lock)} estimate={priceLabel}>Script only</Button>
              </div>
            ) : <Button size="sm" onClick={() => void generate(kind)} disabled={Boolean(busy) || approvalLocked || !upstreamReady || Boolean(lock)} estimate={priceLabel}
              title={!upstreamReady ? `Approve ${names[upKind!].noun} v${upstream.version} first` : undefined}>Rewrite from v{upstream.version}</Button>}
          </div>
        )}
        {/* a paid chain never starts without its price: with no shot list part from /writing-estimate, only the script-only button runs */}
        {staleBanner && chain && !chain.price && !lock && <p className="w-[720px] max-w-full -mt-3 text-12 text-fg-3 inline-flex items-center gap-1.5"><LockIcon className="i size-3.5" />The shot list price did not load, so script and shots cannot be rewritten in one click. Script only is priced on its own.</p>}
        {staleBanner && chain?.paid && <p className="w-[720px] max-w-full -mt-3 text-12 text-fg-3">About {chain.paid}: the script now, then the shot list, which is priced again after the new script is approved and waits if that price is refused or would pass the cap.</p>}

        {doc?.storyWarnings?.length ? (
          <div className="banner w-[720px] max-w-full" role="status">
            <AlertIcon className="i size-[18px] text-amber" />
            <div className="flex-1 text-13 text-fg-2">
              <p className="text-amber font-medium">Story warning: review before approving.</p>
              <ul>{doc.storyWarnings.map((warning) => <li key={warning}>{warning}</li>)}</ul>
            </div>
          </div>
        ) : null}

        {checkpoint && <FirstSeconds lines={checkpoint} onJump={jump} />}

        {kind === 'shot_list' && focusShot && doc && (
          // sticky under the top bar, so the way back stays in reach while the shot is edited further down
          <div className="sticky top-[var(--topbar-h)] z-[5] self-stretch -mx-8 px-8 max-[699px]:-mx-3 max-[699px]:px-3 py-1.5 -my-3 bg-ink flex justify-center"><div className="w-[720px] max-w-full flex items-center gap-2">
            <Link href={href('board', focusShot.id)} className="btn text sm -ml-2 no-underline">
              <ArrowRightIcon className="i rotate-180" />Back to shot {String(focusShot.ordinal).padStart(2, '0')}
            </Link>
            <Button variant="text" size="sm" className="ml-auto -mr-2" onClick={() => setShowAll((all) => !all)}>
              {showAll ? 'Collapse other shots' : `Show all ${(content as ContentOf<'shot_list'>).shots.length} shots`}
            </Button>
          </div></div>
        )}

        {doc && content ? (
          <article className="doc" aria-label={`${names[kind].title} v${doc.version}`}>
            {kind === 'bible' && <BibleDoc content={content as ContentOf<'bible'>} saved={doc.content as ContentOf<'bible'>} issues={shown} label={`Series guide · from your logline · ${project.targetSeconds} s target`}
              styleActions={approvedBible && !viewingOld && <StyleActions seed={approvedBible.content.visualRules.style ?? { mode: 'photoreal' }}
                disabled={Boolean(busy) || dirty} pending={busy?.action === 'style'} create={(seed) => void restyle(seed)} />}
              disabled={approvalLocked} readOnly={viewingOld} onChange={(c) => setDrafts((d) => ({ ...d, [doc.id]: c }))} onTouch={(p) => setTouched((t) => new Set(t).add(p))} />}
            {kind === 'script' && <ScriptDoc content={content as ContentOf<'script'>} saved={doc.content as ContentOf<'script'>} issues={shown}
              label={`Episode ${episode.number} · ${(content as ContentOf<'script'>).targetSeconds} s target · from series guide v${data.documents.find((d) => d.id === doc.sourceDocumentId)?.version ?? '?'}`}
              disabled={approvalLocked} readOnly={viewingOld} onChange={(c) => setDrafts((d) => ({ ...d, [doc.id]: c }))} onTouch={(p) => setTouched((t) => new Set(t).add(p))} />}
            {kind === 'shot_list' && <ShotListDoc content={content as ContentOf<'shot_list'>} saved={doc.content as ContentOf<'shot_list'>} issues={shown}
              label={`Episode ${episode.number} · from episode v${data.documents.find((d) => d.id === doc.sourceDocumentId)?.version ?? '?'}`}
              cast={bible?.content.characters ?? []} propsList={bible?.content.props ?? []} locations={bible?.content.locations ?? []} focus={showAll ? null : focusShot?.ordinal ?? null} targetSeconds={project.targetSeconds}
              disabled={approvalLocked} readOnly={viewingOld} onChange={(c) => setDrafts((d) => ({ ...d, [doc.id]: c }))} onTouch={(p) => setTouched((t) => new Set(t).add(p))} />}
          </article>
        ) : busyHere?.action !== 'generate' && (
          <div className="w-[720px] max-w-full">
            <EmptyState title={`No ${names[kind].noun} yet`}>
              {upstreamReady ? (
                <>
                  <p className="text-fg-3 max-w-[460px] -mt-4">{kind === 'bible' ? <>The series guide is written from your logline: <span className="serif text-fg-2">“{project.logline}”</span></> : `It is written from ${names[upKind!].noun} v${upstream!.version}, approved. You can edit every line before you approve it.`}</p>
                  <div className="flex flex-col gap-2 items-start">
                    {!repairNeeded && <Button variant="primary" disabled={Boolean(busy) || approvalLocked || Boolean(lock)} onClick={() => void generate(kind)} estimate={priceLabel}>{lock && <LockIcon />}Write {names[kind].noun}</Button>}
                    {lock && lockReason}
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
      <SideSheet open={confirmChain && Boolean(edits && chain)} title="Replace your shot list edits?" initialFocus={chainStay} onClose={() => setConfirmChain(false)}>
        {edits && chain && upstream && <div className="flex flex-col gap-5">
          <p className="text-14 text-fg-2">Rewriting from guide v{upstream.version} writes a new script, approves it, and writes a new shot list from it.
            {' '}Your edits will be replaced: {[edits.changed.length > 0 && `${shotNames(edits.changed)} changed`, edits.added.length > 0 && `${shotNames(edits.added)} added`, edits.removed > 0 && `${edits.removed} ${edits.removed === 1 ? 'shot' : 'shots'} taken out`].filter(Boolean).join(', ')}.</p>
          <p className="text-13 text-fg-3">They stay in shot list v{edits.version}, in its history. Script only rewrites the script and leaves the shot list as it is.</p>
          <div className="flex gap-2 justify-end flex-wrap">
            <Button ref={chainStay} variant="text" onClick={() => { setConfirmChain(false); void generate('script'); }} disabled={Boolean(busy) || approvalLocked || Boolean(lock)} estimate={priceLabel}>Script only</Button>
            <Button variant="primary" onClick={() => void rewriteScriptAndShots()} disabled={Boolean(busy) || approvalLocked || Boolean(lock) || !chain.price} estimate={chain.price}>Rewrite anyway</Button>
          </div>
        </div>}
      </SideSheet>
      <ImpactSheet impact={impactPreview?.impact ?? null} subject={impactPreview?.thenShots ? `Approving script v${impactPreview.document.version}` : 'This approval'}
        after={impactPreview?.thenShots ? `Then the rewrite you started goes on: the shot list is written from script v${impactPreview.document.version}${free ? '' : ', priced again first'}.` : undefined} writing={busy !== null} onCancel={cancelImpact} onConfirm={() => void confirmImpact()} />
    </div>
  );
}

/** "shot 03", "shots 02, 05, 08 and 12": every number, so the user can find each edit. */
function shotNames(ordinals: number[]) {
  const names = ordinals.map((n) => String(n).padStart(2, '0'));
  return ordinals.length === 1 ? `shot ${names[0]}` : `shots ${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

function subItems(kind: DocumentKind, content: ContentOf<DocumentKind>) {
  if (kind === 'bible') {
    const b = content as ContentOf<'bible'>;
    return [
      { key: 'style', label: 'visual style' },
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
  if (!bible) return <p className="text-13 text-fg-3">Cast, locations, and promises appear here once the series guide is written.</p>;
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
