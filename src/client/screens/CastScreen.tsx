import { useState } from 'react';
import type { SpendSummary } from '../data/fixtures';
import type { Asset, BibleInput, Character, Project } from '../../shared';
import { approvedOf, latest, standInLabel, type WorkshopApi } from '../data/workshop';
import { Link, stagePath } from '../route';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { Frame } from '../ui/Frame';
import { AlertIcon, ArrowRightIcon, CrossIcon, LockIcon } from '../ui/icons';
import { StatusMarker } from '../ui/StatusMarker';
import { Chip } from '../ui/Tag';
import { useMutations } from './workshop/useMutations';
import { chargeNote, estimateLabel, paidLocked, useElapsed, useWorkshopData } from './workshop/useWorkshop';

const without = <T,>(record: Record<string, T>, key: string) => Object.fromEntries(Object.entries(record).filter(([k]) => k !== key));

type Props = { project: Project; spend: SpendSummary; api: WorkshopApi };

/** Cast & look: the look strip from the approved bible, then one contact-sheet card per character reference. */
export function CastScreen({ project, spend, api }: Props) {
  const { load, retry, refresh } = useWorkshopData(api, project);
  // per character: start time while generating, -1 while approving
  const { run, pending, refreshAlert } = useMutations<number>(refresh);
  const [failures, setFailures] = useState<Record<string, { title: string; detail: string }>>({});
  const [selected, setSelected] = useState<Record<string, string>>({});

  if (load.status === 'loading') {
    return <main className="flex-1 px-8 py-8"><p role="status" className="text-fg-3 inline-flex items-center gap-2"><span className="spin" aria-hidden="true" />Loading the cast…</p></main>;
  }
  if (load.status === 'error') {
    return (
      <main className="flex-1 px-8 py-8 max-w-[880px]">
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
      <main className="flex-1 px-8 py-8">
        <EmptyState title="No cast yet">
          <p className="text-fg-3 max-w-[460px] -mt-4">Characters come from the approved bible. {bibleDoc ? `Bible v${bibleDoc.version} is ${bibleDoc.status}; approve it in the story workshop.` : 'Write the bible in the story workshop first.'}</p>
          <Link href={stagePath(project.id, 'story')} className="btn secondary no-underline">Open story workshop</Link>
        </EmptyState>
      </main>
    );
  }

  const estimate = data.estimates.reference;
  const locked = paidLocked(project, spend) && estimate > 0;
  const cards = data.characters.map((character) => {
    const versions = data.references.filter((a) => a.characterId === character.id).sort((a, b) => a.version - b.version);
    const info = bible.characters.find((c) => c.slug === character.slug);
    const shown = versions.find((v) => v.id === selected[character.id]) ?? versions.find((v) => v.id === character.approvedAssetId) ?? versions.at(-1);
    return { character, info, versions, shown, awaiting: Boolean(shown && shown.id !== character.approvedAssetId) };
  });
  const approvedCount = cards.filter((c) => c.character.approvedAssetId).length;
  // one filled primary per view: the first card waiting for approval, or the way on once every reference is approved
  const primaryId = cards.find((c) => c.awaiting && !pending[c.character.id])?.character.id;
  const allApproved = approvedCount === cards.length;

  const generate = async (character: Character, version: number) => {
    setFailures((f) => without(f, character.id));
    const out = await run(character.id, Date.now(), {
      write: () => api.generateReference(project, character.id),
      committed: () => setSelected((s) => without(s, character.id)),
      written: () => `${character.name} reference v${version} was generated`,
    });
    if (out.status === 'failed') setFailures((f) => ({ ...f, [character.id]: { title: `Reference v${version} was not generated.`, detail: `${out.error}. ${chargeNote(estimate)}` } }));
  };
  const approve = async (character: Character, asset: Asset) => {
    setFailures((f) => without(f, character.id));
    const out = await run(character.id, -1, {
      write: () => api.approveReference(character.id, asset.id),
      written: () => `${character.name} reference v${asset.version} was approved`,
    });
    if (out.status === 'failed') setFailures((f) => ({ ...f, [character.id]: { title: `v${asset.version} was not approved.`, detail: `${out.error}. Nothing was charged, and the approved reference is unchanged.` } }));
  };

  return (
    <div className="flex-1 flex flex-col">
      <section className="look" aria-label="Look">
        <LookItem label="Format"><span className="text-14 num whitespace-nowrap">9:16 · 720×1280</span></LookItem>
        <span className="sep" aria-hidden="true" />
        <LookItem label="Palette"><span className="text-13 text-fg-2">{bible.visualRules.palette.join(' · ')}</span></LookItem>
        <span className="sep" aria-hidden="true" />
        <LookItem label="Lens and light"><span className="text-13 text-fg-2 max-w-[360px] block">{bible.visualRules.lensLighting.join(' · ')}</span></LookItem>
        <span className="sep max-[1279px]:hidden" aria-hidden="true" />
        <LookItem label="Locations" className="max-[1279px]:hidden">
          <span className="flex gap-3 flex-wrap">{bible.locations.map((l, i) => <span key={l.slug} className="inline-flex items-center gap-1.5 text-13 text-fg-2"><Chip label={`L${i + 1}`} />{l.name}</span>)}</span>
        </LookItem>
        <Link href={stagePath(project.id, 'story')} className="btn text ml-auto no-underline">Edit look</Link>
      </section>

      <main className="flex-1 p-8 flex flex-col gap-6">
        <div className="flex items-end gap-6">
          <div className="flex flex-col gap-1 mr-auto">
            <h1 className="text-20 font-semibold">Cast references</h1>
            <p className="text-13 text-fg-3">One approved 9:16 reference per character. Every keyframe is generated from these.</p>
          </div>
          <span className="text-13 text-fg-3 num">{approvedCount} of {cards.length} approved</span>
        </div>

        {approvedBible && bibleDoc && bibleDoc.version > approvedBible.version && (
          <div className="banner" role="status">
            <span className="st stale" aria-hidden="true"><span className="d" /></span>
            <p className="flex-1 text-13 text-fg-2"><span className="text-amber font-medium">Newer bible draft.</span> Bible v{bibleDoc.version} is {bibleDoc.status}; this cast follows approved v{approvedBible.version} until you approve the newer one.</p>
            <Link href={stagePath(project.id, 'story')} className="btn text no-underline">Open bible v{bibleDoc.version}</Link>
          </div>
        )}

        {refreshAlert()}

        <div className="cast-grid">
          {cards.map(({ character, info, versions, shown, awaiting }) => (
            <CastCard key={character.id} character={character} info={info} versions={versions} shown={shown} awaiting={awaiting}
              primary={primaryId === character.id} startedAt={pending[character.id]} failure={failures[character.id]}
              estimate={estimate} locked={locked} url={api.referenceUrl}
              onSelect={(asset) => setSelected((s) => ({ ...s, [character.id]: asset.id }))}
              onGenerate={() => void generate(character, versions.length + 1)} onApprove={(asset) => void approve(character, asset)} />
          ))}
        </div>

        {locked && <p className="text-12 text-fg-3 inline-flex items-center gap-1.5"><LockIcon className="i size-3.5" />Planned spend reached. Paid references are off; approving existing versions still works.</p>}

        <div className="banner">
          <AlertIcon className="i size-[18px] text-fg-3" />
          <p className="flex-1 text-13 text-fg-2">Approving a different version keeps every old one. Shots that used the old reference are marked <span className="text-amber">stale</span>; nothing is regenerated until you ask.</p>
          <Link href={stagePath(project.id, 'board')} className={`btn ${allApproved ? 'primary' : 'text'} no-underline`}>Production board<ArrowRightIcon /></Link>
        </div>
      </main>
    </div>
  );
}

function LookItem({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return <div className={['flex flex-col gap-1.5 min-w-0', className].filter(Boolean).join(' ')}><span className="text-12 text-fg-3">{label}</span>{children}</div>;
}

type CardProps = {
  character: Character;
  info?: BibleInput['characters'][number];
  versions: Asset[];
  shown?: Asset;
  awaiting: boolean;
  primary: boolean;
  /** Set while a call runs: start time for a generation, -1 for an approval. */
  startedAt?: number;
  failure?: { title: string; detail: string };
  estimate: number;
  locked: boolean;
  url: (asset: Asset) => string;
  onSelect: (asset: Asset) => void;
  onGenerate: () => void;
  onApprove: (asset: Asset) => void;
};

function CastCard({ character, info, versions, shown, awaiting, primary, startedAt, failure, estimate, locked, url, onSelect, onGenerate, onApprove }: CardProps) {
  const generating = startedAt !== undefined && startedAt > 0;
  const approving = startedAt === -1;
  const elapsed = useElapsed(generating ? startedAt : undefined);
  const nextVersion = versions.length + 1;
  const approved = versions.find((v) => v.id === character.approvedAssetId);
  const generateButton = (variant: 'secondary' | 'text') => (
    <Button variant={variant} disabled={locked || startedAt !== undefined} onClick={onGenerate} estimate={estimateLabel(estimate)}>{locked && <LockIcon />}Generate v{nextVersion}</Button>
  );
  const corner = generating ? `v${nextVersion} · generating` : shown ? `v${shown.version}${shown.provider === 'mock' ? ' · mock' : ''}` : undefined;

  return (
    <article className="cast-card" aria-label={character.name} data-needs-action={awaiting || !approved}>
      <div className="flex gap-5 p-5">
        <div className={generating ? 'relative scan veil rounded-sm' : 'relative'}>
          {corner && <span className="corner">{corner}</span>}
          {shown ? <Frame width={200} label={`${character.name} reference v${shown.version}`}><img src={url(shown)} alt="" /></Frame> : <Frame width={200} />}
        </div>
        <div className="flex-1 min-w-0 flex flex-col gap-3">
          <div className="flex flex-col gap-1">
            <h2 className="serif text-[22px] leading-7 font-normal">{character.name}</h2>
            {info && <span className="text-13 text-fg-3">{info.role}</span>}
          </div>
          {generating ? (
            <div className="flex flex-col gap-1" role="status">
              <StatusMarker tone="generating">{`generating v${nextVersion}`}</StatusMarker>
              <span className="text-12 text-fg-3 num">{standInLabel} · {elapsed} elapsed · {estimateLabel(estimate)}</span>
            </div>
          ) : approved && !awaiting ? <StatusMarker tone="approved">{`approved v${approved.version}`}</StatusMarker>
            : shown ? <StatusMarker tone="draft">{`v${shown.version} ready for review`}</StatusMarker>
            : <StatusMarker tone="draft">no reference yet</StatusMarker>}
          {info && (
            <ul className="m-0 p-0 list-none flex flex-col gap-1.5 text-13 leading-[18px] text-fg-2">
              {info.identityRules.map((rule) => <li key={rule} className="flex gap-2"><span aria-hidden="true" className="text-fg-3">-</span>{rule}</li>)}
            </ul>
          )}
          {versions.length > 0 && (
            <div className="flex flex-col gap-2 mt-1">
              <span className="text-12 text-fg-3">Versions</span>
              <div className="flex gap-y-2.5 flex-wrap">
                {versions.map((v) => (
                  <button key={v.id} type="button" className="thumb" aria-pressed={v.id === shown?.id} data-approved={v.id === character.approvedAssetId}
                    aria-label={`v${v.version}${v.id === character.approvedAssetId ? ', approved' : ''}`} onClick={() => onSelect(v)}>
                    <Frame width={30}><img src={url(v)} alt="" /></Frame>v{v.version}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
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
              <Button variant={primary ? 'primary' : 'secondary'} busy={approving} disabled={startedAt !== undefined} onClick={() => onApprove(shown)}>
                {approved ? `Use v${shown.version} instead of v${approved.version}` : `Approve v${shown.version}`}
              </Button>
            </>
          ) : <><span className="text-12 text-fg-3">{approved ? 'In use for every keyframe' : 'Written from the bible’s identity rules'}</span>{generateButton('secondary')}</>}
      </div>
    </article>
  );
}
