import { useEffect, useRef, useState } from 'react';
import type { Asset, BibleInput, Character, EstimateResponse, Project, StalenessImpact } from '../../shared';
import { predatesNeutralPropRule, referenceNeutralAppearance } from '../../shared/prop-reference';
import { assetUrl } from '../data/api';
import { type JobState, type RunningJob, type WorkshopApi } from '../data/workshop';
import { approvedOf, castCards, latest } from '../../shared/progress';
import { Link, useStagePath } from '../route';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { Frame } from '../ui/Frame';
import { AlertIcon, ArrowRightIcon, CrossIcon, LockIcon } from '../ui/icons';
import { StatusMarker } from '../ui/StatusMarker';
import { approveEach, approveLabel, BATCH, useFastReview, type Approval } from './production/useWrites';
import { Chip } from '../ui/Tag';
import { useMutations } from './workshop/useMutations';
import { hasImpact, ImpactSheet } from './workshop/impact';
import { blockedBy, chargeNote, estimateLabel, useElapsed, useWorkshopData } from './workshop/useWorkshop';

const without = <T,>(record: Record<string, T>, key: string) => Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

/** Mock fast review: characters with a shown reference and none approved; an approved reference is never replaced. */
const readyRefsOf = (cards: ReturnType<typeof castCards>, project: Project, api: WorkshopApi): Approval[] => project.providerMode !== 'mock' ? [] : cards.flatMap(({ character, shown }) =>
  shown && !character.approvedAssetId ? [{ id: character.id, label: character.name, assetId: shown.id, approve: () => api.approveReference(character.id, shown.id, null) }] : []);

type Props = { project: Project; episode: { number: number }; api: WorkshopApi };
type CastCardData = ReturnType<typeof castCards>[number];

/** Cast & look: the look strip from the approved bible, then one contact-sheet card per character reference. */
export function CastScreen({ project, episode, api }: Props) {
  const { load, retry, refresh, repricing } = useWorkshopData(api, project, episode.number);
  const href = useStagePath(project.id);
  // per character: start time while generating, -1 while approving
  const { run, pending, refreshAlert, approvalLocked, beginApproval, endApproval, confirmApproval } = useMutations<number>(refresh);
  const [failures, setFailures] = useState<Record<string, { title: string; detail: string }>>({});
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [jobStates, setJobStates] = useState<Record<string, JobState>>({});
  // the server runs one reference job per project: the characters it covers own Generate, claimed in the click itself so a second same-turn click is refused before any render
  const generators = useRef(new Set<string>());
  const [generating, setGenerating] = useState<string[]>([]);
  const [impactPreview, setImpactPreview] = useState<{ character: Character; asset: Asset; impact: StalenessImpact } | null>(null);
  const [previewing, setPreviewing] = useState(false);

  /** Queues one reference job (or follows `job`, already running after a reload, or `queued`, the one "Generate all" job) and waits for the server to store it. */
  const generate = async (character: Character, version: number, price: EstimateResponse, job?: RunningJob, queued?: Promise<string>) => {
    if (!job && !queued && generators.current.size > 0) return;
    generators.current.add(character.id);
    setGenerating([...generators.current]);
    const state = (s: JobState) => setJobStates((all) => ({ ...all, [character.id]: s }));
    let charged = Boolean(job);
    setFailures((f) => without(f, character.id));
    state(job?.state ?? 'queued');
    const out = await run(character.id, job?.startedAt ?? Date.now(), {
      write: async () => {
        const jobId = job?.id ?? await (queued ?? api.generate(project.id, { kind: 'character_ref', target: { scope: 'character', characterId: character.id } }));
        charged = true;
        await api.waitForJob(jobId, state);
      },
      committed: () => setSelected((s) => without(s, character.id)),
      written: () => `${character.name} reference v${version} was generated`,
    }).finally(() => {
      generators.current.delete(character.id);
      setGenerating([...generators.current]);
    });
    if (out.status === 'failed') {
      setFailures((f) => ({ ...f, [character.id]: { title: `Reference v${version} was not generated.`, detail: `${out.error}. ${chargeNote(charged ? price.maxReservationUsdMicros : 0)}` } }));
    }
  };
  /** One server job for every character without a current reference; each of their cards follows it. */
  const generateAll = (targets: CastCardData[], prices: Record<string, EstimateResponse>) => {
    if (generators.current.size > 0) return;
    const queued = api.generate(project.id, { kind: 'character_ref', target: { scope: 'missing' } });
    // each card's failure note names its own reference's price, not the whole job's
    for (const { character, versions } of targets) void generate(character, versions.length + 1, prices[character.id], undefined, queued);
  };
  const approve = async (character: Character, asset: Asset, expectedApprovedId?: string | null) => {
    setFailures((f) => without(f, character.id));
    const out = await run(character.id, -1, {
      write: () => api.approveReference(character.id, asset.id, expectedApprovedId),
      written: () => `${character.name} reference v${asset.version} was approved`,
    });
    if (out.status === 'failed' && out.error.includes('approval changed')) {
      await refresh().catch(() => undefined);
      setFailures((f) => ({ ...f, [character.id]: { title: `v${asset.version} was not approved: ${character.name} changed elsewhere meanwhile.`, detail: 'The impact you confirmed is out of date. The card shows the current reference; approve again to see the new impact.' } }));
    } else if (out.status === 'failed') {
      setFailures((f) => ({ ...f, [character.id]: { title: `v${asset.version} was not approved.`, detail: `${out.error}. Nothing was charged, and the approved reference is unchanged.` } }));
    }
  };
  const requestApproval = async (character: Character, asset: Asset) => {
    if (!beginApproval()) return;
    setPreviewing(true);
    try {
      const impact = await api.characterReferenceImpact(project.id, character.id, asset.id);
      if (hasImpact(impact)) setImpactPreview({ character, asset, impact });
      else { await approve(character, asset, character.approvedAssetId); endApproval(); }
    } catch (error) {
      setFailures((f) => ({ ...f, [character.id]: { title: `v${asset.version} was not approved.`, detail: `${error instanceof Error ? error.message : 'The impact could not be read.'} Nothing was charged.` } }));
      endApproval();
    } finally { setPreviewing(false); }
  };
  const cancelImpact = () => { setImpactPreview(null); endApproval(); };
  const confirmImpact = () => {
    if (!impactPreview) return;
    const { character, asset } = impactPreview;
    return confirmApproval(async () => { try { await approve(character, asset, character.approvedAssetId); } finally { setImpactPreview(null); } });
  };
  // each item is checked against a fresh read first, so the batch never approves over a newer choice
  const review = useFastReview((noun: 'reference', items) => run(BATCH, -1, {
    write: (signal) => approveEach(noun, items, async () => readyRefsOf(castCards(await refresh(), selected), project, api), signal),
    written: (r) => `Approved ${r.approved} of ${r.total} references`,
  }), pending[BATCH] !== undefined);

  // reference jobs still running from before a reload: show them and follow each to the end, without queuing another
  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current || load.status !== 'ready') return;
    resumed.current = true;
    const { data } = load;
    for (const job of data.jobs.filter((j) => j.kind === 'character_ref')) {
      // one job can cover several characters (the server's `missing` scope); each card follows it
      for (const character of data.characters.filter((c) => job.itemKeys.includes(c.id))) {
        const version = data.references.filter((a) => a.characterId === character.id).length + 1;
        void generate(character, version, data.estimates.references[character.id], job);
      }
    }
  });

  if (load.status === 'loading') {
    return <main className="cast-screen flex-1 px-8 py-8 max-[699px]:px-4"><p role="status" className="text-fg-3 inline-flex items-center gap-2"><span className="spin" aria-hidden="true" />Loading the cast…</p></main>;
  }
  if (load.status === 'error') {
    return (
      <main className="cast-screen flex-1 px-8 py-8 max-[699px]:px-4 max-w-[880px]">
        <div className="banner err" role="alert">
          <CrossIcon className="i size-[18px] text-red-text" />
          <div className="flex-1 flex flex-col gap-0.5">
            <span className="what">The cast did not load.</span>
            <span className="text-12 text-fg-3">{load.message}. Nothing was charged, and no reference changed.</span>
          </div>
          <Button size="sm" onClick={retry}>Try again</Button>
        </div>
      </main>
    );
  }

  const { data } = load;
  // the cast follows the newest approved bible; a newer draft does not take it away until it is approved
  const bibleDoc = latest(data.documents, 'bible');
  const approvedBible = approvedOf(data.documents, 'bible');
  const bible = approvedBible?.content;
  if (!bible || data.characters.length === 0) {
    return (
      <main className="cast-screen flex-1 px-8 py-8 max-[699px]:px-4">
        <EmptyState title="No cast yet">
          <p className="text-fg-3 max-w-[460px] -mt-4">Characters come from the approved series guide. {bibleDoc ? `Series guide v${bibleDoc.version} is ${bibleDoc.status}; approve it in the story workshop.` : 'Write the series guide in the story workshop first.'}</p>
          <Link href={href('story')} className="btn secondary no-underline">Open story workshop</Link>
        </EmptyState>
      </main>
    );
  }

  const subjects = castCards(data, selected);
  const cast = subjects.filter(({ character }) => character.kind !== 'prop');
  const props = subjects.filter(({ character }) => character.kind === 'prop');
  // screen order: cast first, then props, so the primary action follows what the user sees
  const cards = [...cast, ...props];
  const shots = approvedOf(data.documents, 'shot_list')?.content.shots;
  const overriddenProps = new Set(shots?.flatMap((shot) => shot.propStates?.map(({ slug }) => slug) ?? []));
  // a character or prop with no current reference: "Generate all" queues one job for all of them
  const missing = cards.filter(({ versions }) => versions.every((v) => v.staleAt !== null));
  const approvedCount = cards.filter((c) => c.character.approvedAssetId).length;
  const readyRefs = readyRefsOf(cards, project, api).filter((r) => pending[r.id] === undefined);
  // one filled primary per view: the batch approval when it is offered, else the first card waiting for approval, or the way on once every reference is approved
  const primaryId = readyRefs.length > 0 ? undefined : cards.find((c) => c.awaiting && !pending[c.character.id])?.character.id;
  const allApproved = approvedCount === cards.length;
  const missingPrice = data.estimates.missingReferences;
  // prices from before a mode switch lock every generate button until they are read again
  const missingLock = repricing ?? blockedBy(missingPrice);
  // the server runs one reference job per project, so a running one holds every other Generate
  const running = cards.filter((c) => generating.includes(c.character.id));
  const waitingFor = running.length > 1 ? `the ${running.length} running references are` : running.length ? `${running[0].character.name}’s reference is` : undefined;

  const renderCard = ({ character, versions, shown, awaiting }: (typeof cards)[number]) => (
    <CastCard key={character.id} character={character} info={character.kind === 'prop' ? undefined : bible.characters.find((c) => c.slug === character.slug)}
      propDescription={character.kind === 'prop' ? bible.props?.find((p) => p.slug === character.slug)?.description : undefined}
      editGuideHref={`${href('story')}${href('story').includes('?') ? '&' : '?'}document=bible`}
      hasPropOverride={character.kind === 'prop' && overriddenProps.has(character.slug)}
      shotCount={shots?.length ?? 0} usedIn={shots?.filter((shot) => (character.kind === 'prop' ? shot.propSlugs ?? [] : shot.castSlugs).includes(character.slug)).map((shot) => shot.ordinal)} versions={versions} shown={shown} awaiting={awaiting}
      primary={primaryId === character.id} locked={review.busy || previewing || approvalLocked || Boolean(impactPreview) || Boolean(repricing)} startedAt={pending[character.id]} waitingFor={waitingFor} jobState={jobStates[character.id] ?? 'queued'} failure={failures[character.id]}
      estimate={data.estimates.references[character.id]}
      onSelect={(asset) => setSelected((s) => ({ ...s, [character.id]: asset.id }))}
      onGenerate={() => void generate(character, versions.length + 1, data.estimates.references[character.id])} onApprove={(asset) => void requestApproval(character, asset)} />
  );

  return (
    <div className="cast-screen flex-1 flex flex-col">
      <section className="look" aria-label="Look">
        <LookItem label="Format" className="flex-none"><span className="text-14 num whitespace-nowrap">9:16 · 720×1280</span></LookItem>
        <span className="sep" aria-hidden="true" />
        <LookItem label="Palette"><span className="text-13 text-fg-2">{bible.visualRules.palette.join(' · ')}</span></LookItem>
        <span className="sep" aria-hidden="true" />
        <LookItem label="Lens and light"><span className="text-13 text-fg-2 max-w-[360px] block">{bible.visualRules.lensLighting.join(' · ')}</span></LookItem>
        <span className="sep max-[1279px]:hidden" aria-hidden="true" />
        <LookItem label="Locations" className="max-[1279px]:hidden">
          <span className="flex gap-3 flex-wrap">{bible.locations.map((l, i) => <span key={l.slug} className="inline-flex items-center gap-1.5 text-13 text-fg-2"><Chip label={`L${i + 1}`} />{l.name}</span>)}</span>
        </LookItem>
        <Link href={href('story')} className="btn text ml-auto no-underline">Edit look</Link>
      </section>

      <main className="flex-1 p-8 max-[699px]:p-4 flex flex-col gap-6">
        <div className="flex items-end gap-6 max-[699px]:flex-wrap max-[699px]:gap-3">
          <div className="flex flex-col gap-1 mr-auto">
            <h1 className="text-20 font-semibold">Cast references</h1>
            {episode.number > 1 && allApproved && <p className="text-13 text-fg-2">Reusing approved references · $0</p>}
            <p className="text-13 text-fg-3">{props.length ? 'Approve one 9:16 reference per character and prop. Each keyframe uses the references for its shot.' : 'One approved 9:16 reference per character. Every keyframe is generated from these.'}</p>
          </div>
          <span className="text-13 text-fg-3 num whitespace-nowrap">{approvedCount} of {cards.length} approved</span>
          {missing.length > 1 && (
            <Button variant={readyRefs.length > 0 || primaryId ? 'secondary' : 'primary'} estimate={estimateLabel(missingPrice)}
              disabled={Boolean(missingLock) || generating.length > 0 || review.busy || previewing || approvalLocked || Boolean(impactPreview)} onClick={() => generateAll(missing, data.estimates.references)}>
              {missingLock && <LockIcon />}Generate all {missing.length}
            </Button>
          )}
          {readyRefs.length > 0 && <Button variant="primary" busy={review.busy} disabled={approvalLocked} onClick={() => void review.approve('reference', readyRefs)}>{approveLabel(readyRefs.length, 'reference')}</Button>}
          {allApproved && <Link href={href('board')} className="btn primary no-underline">Production board<ArrowRightIcon /></Link>}
        </div>
        {(repricing || (missing.length > 1 && missingLock)) && <p className="text-12 text-fg-3 -mt-4 inline-flex items-center gap-1.5"><LockIcon className="i size-3.5" />{repricing ?? `The server will not queue the references: ${missingLock}.`}</p>}

        {review.banner({ reference: readyRefs })}

        {approvedBible && bibleDoc && bibleDoc.version > approvedBible.version && (
          <div className="banner" role="status">
            <span className="st stale" aria-hidden="true"><span className="d" /></span>
            <p className="flex-1 text-13 text-fg-2"><span className="text-amber font-medium">Newer series guide draft.</span> Series guide v{bibleDoc.version} is {bibleDoc.status}; this cast follows approved v{approvedBible.version} until you approve the newer one.</p>
            <Link href={href('story')} className="btn text no-underline">Open series guide v{bibleDoc.version}</Link>
          </div>
        )}

        {refreshAlert()}

        {/* one contact sheet: props follow the cast in the same columns, so a typical cast of two and a prop fills a 1440 px row */}
        <div className="cast-grid">{cards.map(renderCard)}</div>

        <div className="banner">
          <AlertIcon className="i size-[18px] text-fg-3" />
          <p className="flex-1 text-13 text-fg-2">Approving a different version keeps every old one. Shots that used the old reference are marked <span className="text-amber">stale</span>; nothing is regenerated until you ask.</p>
          {!allApproved && <Link href={href('board')} className="btn text no-underline">Production board<ArrowRightIcon /></Link>}
        </div>
      </main>
      <ImpactSheet impact={impactPreview?.impact ?? null} subject={`${impactPreview?.character.name}’s reference change`} writing={impactPreview ? pending[impactPreview.character.id] !== undefined : false}
        onCancel={cancelImpact} onConfirm={() => void confirmImpact()} />
    </div>
  );
}

function LookItem({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return <div className={['flex flex-col gap-1.5 min-w-0', className].filter(Boolean).join(' ')}><span className="text-12 text-fg-3">{label}</span>{children}</div>;
}

type CardProps = {
  character: Character;
  info?: BibleInput['characters'][number];
  propDescription?: string;
  editGuideHref: string;
  hasPropOverride: boolean;
  usedIn?: number[];
  /** The approved shot list's shot count: a subject in every shot reads "used in all 11 shots". */
  shotCount: number;
  versions: Asset[];
  shown?: Asset;
  awaiting: boolean;
  primary: boolean;
  /** True while a batch approval runs: every control here waits, so the batch never overwrites a version picked meanwhile. */
  locked: boolean;
  /** Set while a call runs: start time for a generation, -1 for an approval. */
  startedAt?: number;
  /** What is generating, if anything ("Sora’s reference is"): only one reference job runs per project. */
  waitingFor?: string;
  jobState: JobState;
  failure?: { title: string; detail: string };
  estimate: EstimateResponse;
  onSelect: (asset: Asset) => void;
  onGenerate: () => void;
  onApprove: (asset: Asset) => void;
};

function CastCard({ character, info, propDescription, editGuideHref, hasPropOverride, usedIn, shotCount, versions, shown, awaiting, primary, locked, startedAt, waitingFor, jobState, failure, estimate, onSelect, onGenerate, onApprove }: CardProps) {
  const Heading = 'h2';
  const generating = startedAt !== undefined && startedAt > 0;
  const approving = startedAt === -1;
  const elapsed = useElapsed(generating ? startedAt : undefined);
  const nextVersion = versions.length + 1;
  const approved = versions.find((v) => v.id === character.approvedAssetId);
  const neutralAppearance = character.kind === 'prop' ? referenceNeutralAppearance(shown) : undefined;
  const lock = blockedBy(estimate);
  const generateButton = (variant: 'secondary' | 'text') => (
    <Button variant={variant} disabled={Boolean(lock) || locked || startedAt !== undefined || waitingFor !== undefined} onClick={onGenerate} estimate={estimateLabel(estimate)}>{lock && <LockIcon />}Generate v{nextVersion}</Button>
  );
  const corner = generating ? `v${nextVersion} · generating` : shown ? `v${shown.version}${shown.provider === 'mock' ? ' · free preview' : ''}` : undefined;

  return (
    <article className="cast-card" aria-label={character.name} data-needs-action={awaiting || !approved}>
      <div className="flex gap-5 p-5 max-[699px]:gap-3 max-[699px]:p-4">
        <div className={generating ? 'cast-look-preview relative scan veil rounded-sm' : 'cast-look-preview relative'}>
          {corner && <span className="corner">{corner}</span>}
          {shown ? <Frame width={200} label={`${character.name} reference v${shown.version}`}><img src={assetUrl(shown.id)} alt="" /></Frame> : <Frame width={200} />}
        </div>
        <div className="flex-1 min-w-0 flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <Heading className="serif text-[22px] leading-7 font-normal">{character.name}</Heading>
            {character.kind === 'prop' && <span className="text-13 text-fg-3">prop</span>}
            {info && <span className="text-13 text-fg-3">{info.role}</span>}
            {usedIn && <span className="text-13 text-fg-3">{usedIn.length === 0 ? 'not used in any approved shots in this episode' : usedIn.length === shotCount && shotCount > 1 ? `used in all ${shotCount} shots in this episode` : `used in shots ${usedIn.join(', ')} in this episode`}</span>}
          </div>
          {generating ? (
            <div className="flex flex-col gap-1" role="status">
              <StatusMarker tone="generating">{`generating v${nextVersion}`}</StatusMarker>
              <span className="text-12 text-fg-3 num">{[jobState, `${elapsed} elapsed`, estimateLabel(estimate)].filter(Boolean).join(' · ')}</span>
            </div>
          ) : approved && !awaiting ? <StatusMarker tone="approved">{`approved v${approved.version}`}</StatusMarker>
            : shown ? <StatusMarker tone="draft">{`v${shown.version} ready for review`}</StatusMarker>
            : <StatusMarker tone="draft">no reference yet</StatusMarker>}
          {info && (
            <ul className="m-0 p-0 list-none flex flex-col gap-1.5 text-13 leading-[18px] text-fg-2">
              {info.identityRules.map((rule) => <li key={rule} className="flex gap-2"><span aria-hidden="true" className="text-fg-3">-</span>{rule}</li>)}
            </ul>
          )}
          {propDescription && <p className="text-13 leading-[18px] text-fg-2">{propDescription}</p>}
          {neutralAppearance && (
            <div className="flex flex-col items-start gap-1 text-13 leading-[18px] text-fg-2">
              <p className="break-words max-w-full">Neutral look used for the reference: {neutralAppearance}</p>
              <Link href={editGuideHref} className="underline">Edit neutral appearance in the guide</Link>
            </div>
          )}
          {hasPropOverride && predatesNeutralPropRule(approved) && (
            <p className="text-13 leading-[18px] text-fg-2">Generate a new reference for consistent prop states across shots.</p>
          )}
          {versions.length > 0 && (
            <div className="flex flex-col gap-2 mt-1">
              <span className="text-12 text-fg-3">Versions</span>
              <div className="flex gap-y-2.5 flex-wrap">
                {versions.map((v) => (
                  <button key={v.id} type="button" className="thumb" aria-pressed={v.id === shown?.id} data-approved={v.id === character.approvedAssetId}
                    aria-label={`v${v.version}${v.id === character.approvedAssetId ? ', approved' : ''}`} disabled={locked} onClick={() => onSelect(v)}>
                    <Frame width={30}><img src={assetUrl(v.id)} alt="" /></Frame>v{v.version}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
      {waitingFor && !generating && !lock && <p className="mx-5 mb-4 text-12 text-fg-3">One reference generates at a time. Generate opens again when {waitingFor} done.</p>}
      {lock && !generating && <p className="mx-5 mb-4 text-12 text-fg-3 inline-flex items-center gap-1.5"><LockIcon className="i size-3.5" />The server will not queue a new version: {lock}.</p>}
      {failure && (
        <div className="mx-5 mb-4 flex gap-2 items-start text-12 text-red-text" role="alert">
          <CrossIcon className="i size-3 mt-0.5" /><span><span className="font-medium">{failure.title}</span> {failure.detail}</span>
        </div>
      )}
      <div className="foot">
        {generating ? <><span /><Button disabled busy>Generating</Button></>
          : awaiting && shown ? (
            <>
              {generateButton('text')}
              <Button variant={primary ? 'primary' : 'secondary'} busy={approving} disabled={locked || startedAt !== undefined} onClick={() => onApprove(shown)}>
                {approved ? `Use v${shown.version} instead of v${approved.version}` : `Approve v${shown.version}`}
              </Button>
            </>
          ) : <><span className="text-12 text-fg-3">{character.kind === 'prop' ? (approved ? 'In use for every keyframe that shows it' : 'Uses the guide’s neutral appearance, or derives one if not set') : approved ? 'In use for every keyframe that shows them' : 'Written from the series guide’s identity rules'}</span>{generateButton('secondary')}</>}
      </div>
    </article>
  );
}
