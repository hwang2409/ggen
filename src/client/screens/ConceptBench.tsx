import { useCallback, useEffect, useRef, useState, type ClipboardEvent, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import type { Concept, ConceptDraft, Project, UpdateConceptRequest } from '../../shared';
import { ApiError } from '../data/api';
import { benchSize, createConcepts, listConcepts, promoteConcept, updateConcept } from '../data/concepts';
import { loglineError, tropeOptions } from '../data/fixtures';
import { Link, stagePath } from '../route';
import { Button } from '../ui/Button';
import { EmptyState } from '../ui/EmptyState';
import { Field } from '../ui/Field';
import { AlertIcon, CheckIcon, CrossIcon } from '../ui/icons';
import { usd } from '../ui/SpendMeter';

/** One logline being written on the bench. Counts stay text while typed; they are checked on save. */
export type Draft = { key: string; logline: string; tropes: string[]; hookSentence: string; castCount: string; locationCount: string; targetSeconds: number };

export const newDraft = (logline = ''): Draft => ({ key: crypto.randomUUID(), logline, tropes: [], hookSentence: '', castCount: '', locationCount: '', targetSeconds: 45 });

type Lists = { active: Concept[]; archived: Concept[]; promoted: Concept[] };
type Load = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; lists: Lists };

const fetchLists = () => Promise.all([listConcepts('active'), listConcepts('archived'), listConcepts('promoted')])
  .then(([active, archived, promoted]) => ({ active, archived, promoted }));

const fullBench = `The bench holds ${benchSize} active loglines. Archive one first`;
const reason = (cause: unknown) => cause instanceof Error ? cause.message : String(cause);
/** For writes that add active rows (save, restore), where the server's 409 means the bench is full. */
const addReason = (cause: unknown) => cause instanceof ApiError && cause.status === 409 ? fullBench : reason(cause);

const countError = (value: string, max: number) => {
  const text = value.trim();
  return text === '' || (/^\d+$/.test(text) && Number(text) >= 1 && Number(text) <= max) ? undefined : `Whole number, 1–${max}`;
};
const draftErrors = (d: Draft) => ({ logline: loglineError(d.logline), castCount: countError(d.castCount, 30), locationCount: countError(d.locationCount, 50) });
const isValid = (d: Draft) => !Object.values(draftErrors(d)).some(Boolean);
const toCount = (value: string) => value.trim() === '' ? null : Number(value);

function toRequest(d: Draft): ConceptDraft {
  const cast = toCount(d.castCount);
  const locations = toCount(d.locationCount);
  return {
    logline: d.logline.trim(), tropes: d.tropes, targetSeconds: d.targetSeconds,
    ...(d.hookSentence.trim() ? { hookSentence: d.hookSentence.trim() } : {}),
    ...(cast === null ? {} : { castCount: cast }),
    ...(locations === null ? {} : { locationCount: locations }),
  };
}
const toPatch = (d: Draft): UpdateConceptRequest => ({
  logline: d.logline.trim(), tropes: d.tropes, targetSeconds: d.targetSeconds,
  hookSentence: d.hookSentence.trim() || null, castCount: toCount(d.castCount), locationCount: toCount(d.locationCount),
});
const fromConcept = (c: Concept): Draft => ({
  key: c.id, logline: c.logline, tropes: c.tropes, hookSentence: c.hookSentence ?? '',
  castCount: c.castCount?.toString() ?? '', locationCount: c.locationCount?.toString() ?? '', targetSeconds: c.targetSeconds,
});

/** One bench write: what to send, what to clear once it commits, and how to name the outcome. */
type Write<T> = {
  write: () => Promise<T>;
  /** Runs once the write has committed, before the reload: clear drafts here, never earlier. */
  committed?: (result: T) => void;
  /** What the committed write did: "The loglines were saved". */
  written: string;
  /** The message when the write did not commit, so nothing changed. */
  failed: (cause: unknown) => string;
  /** What follows the commit; by default the bench reloads. */
  next?: (result: T) => Promise<void>;
};

/**
 * The bench's one write owner: one write at a time (`busy`). A failed write changes nothing and re-reads the bench quietly, since another tab is the usual cause.
 * A committed write whose reload fails is reported as stored, and its retry only reloads.
 */
function useBenchWrites(show: (lists: Lists) => void) {
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [unrefreshed, setUnrefreshed] = useState<{ written: string; detail: string }>();
  const [reloading, setReloading] = useState(false);

  const reload = async (written: string) => {
    try {
      show(await fetchLists());
      setUnrefreshed(undefined);
    } catch (cause) {
      setUnrefreshed({ written, detail: reason(cause) });
    }
  };

  const run = async <T,>(key: string, { write, committed, written, failed, next }: Write<T>) => {
    setBusy(key);
    setError(undefined);
    setUnrefreshed(undefined);
    try {
      let result: T;
      try {
        result = await write();
      } catch (cause) {
        setError(failed(cause));
        await fetchLists().then(show, () => undefined);
        return;
      }
      committed?.(result);
      await (next ? next(result) : reload(written));
    } finally {
      setBusy(undefined);
    }
  };

  const retry = async (written: string) => {
    setReloading(true);
    try { await reload(written); } finally { setReloading(false); }
  };

  const refreshAlert = unrefreshed && (
    <div className="banner err" role="alert">
      <AlertIcon className="i size-[18px] text-red-text" />
      <div className="flex-1 flex flex-col gap-0.5">
        <span className="what">{unrefreshed.written}, but the bench could not refresh.</span>
        <span className="text-12 text-fg-3">{unrefreshed.detail}. The change is stored; reloading shows it and writes nothing.</span>
      </div>
      <Button size="sm" busy={reloading} disabled={busy !== undefined} onClick={() => void retry(unrefreshed.written)}>Reload</Button>
    </div>
  );

  return { busy, error, setError, run, reload, refreshAlert };
}

type Props = {
  /** Unsaved rows live with the start screen, so leaving the bench for the project list keeps them. */
  drafts: Draft[];
  setDrafts: Dispatch<SetStateAction<Draft[]>>;
  onBack: () => void;
  /** Loads the new project and opens it; rejects with a readable message. */
  onOpened: (project: Project) => Promise<void>;
};

/** Compare up to five of Henry's own loglines, then open exactly one as a mock project. Nothing here generates or spends. */
export function ConceptBench({ drafts, setDrafts, onBack, onOpened }: Props) {
  const [load, setLoad] = useState<Load>({ status: 'loading' });
  const [filter, setFilter] = useState<'active' | 'archived'>('active');
  const [selected, setSelected] = useState<string>();
  const [editing, setEditing] = useState<Draft>();
  // draft errors show after the first save attempt
  const [tried, setTried] = useState(false);
  const [note, setNote] = useState<string>();
  const [focusKey, setFocusKey] = useState<string>();

  const refresh = useCallback(() => fetchLists().then(
    (lists) => setLoad({ status: 'ready', lists }),
    (cause: unknown) => setLoad({ status: 'error', message: reason(cause) }),
  ), []);
  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    void refresh();
  }, [refresh]);

  const show = useCallback((lists: Lists) => setLoad({ status: 'ready', lists }), []);
  // one write at a time: every other write control is disabled while `busy` is set
  const { busy, error, setError, run, reload, refreshAlert } = useBenchWrites(show);

  const lists = load.status === 'ready' ? load.lists : undefined;
  const active = lists?.active ?? [];
  const room = benchSize - active.length - drafts.length;
  const chosen = active.find((c) => c.id === selected);
  const writing = busy !== undefined;

  const focusFirstError = () => requestAnimationFrame(() => document.querySelector<HTMLElement>('[data-bench-editor] [aria-invalid="true"]')?.focus());

  const addDraft = () => {
    if (room <= 0) return;
    const draft = newDraft();
    setDrafts((current) => [...current, draft]);
    setFocusKey(draft.key);
    setNote(undefined);
  };
  const changeDraft = (key: string, patch: Partial<Draft>) => setDrafts((current) => current.map((d) => d.key === key ? { ...d, ...patch } : d));
  const removeDraft = (key: string) => { setDrafts((current) => current.filter((d) => d.key !== key)); setNote(undefined); };

  // several pasted lines into an empty logline fill one row each, up to the bench size
  const pasteLines = (key: string, event: ClipboardEvent<HTMLTextAreaElement>) => {
    const lines = event.clipboardData.getData('text').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    if (lines.length < 2 || drafts.find((d) => d.key === key)?.logline.trim()) return;
    event.preventDefault();
    const extra = lines.slice(1, 1 + Math.max(0, room));
    setDrafts((current) => [...current.map((d) => d.key === key ? { ...d, logline: lines[0] } : d), ...extra.map((line) => newDraft(line))]);
    const dropped = lines.length - 1 - extra.length;
    setNote(dropped > 0 ? `${dropped} pasted ${dropped === 1 ? 'line' : 'lines'} did not fit. The bench holds ${benchSize}.` : undefined);
  };

  const save = () => {
    setTried(true);
    if (!drafts.every(isValid)) { focusFirstError(); return; }
    void run('save', {
      write: () => createConcepts(drafts.map(toRequest)),
      committed: () => { setDrafts([]); setTried(false); setNote(undefined); },
      written: drafts.length === 1 ? 'The logline was saved' : 'The loglines were saved',
      failed: (cause) => `The loglines were not saved. ${addReason(cause)}. Your text is kept.`,
    });
  };

  const saveEdit = () => {
    if (!editing) return;
    if (!isValid(editing)) { setTried(true); focusFirstError(); return; }
    const id = editing.key;
    void run(`edit:${id}`, {
      write: () => updateConcept(id, toPatch(editing)),
      committed: () => setEditing(undefined),
      written: 'The changes were saved',
      failed: (cause) => `The changes were not saved. ${reason(cause)}. Your edits are kept.`,
    });
  };

  const setStatus = (concept: Concept, status: 'active' | 'archived') => void run(`${status}:${concept.id}`, {
    write: () => updateConcept(concept.id, { status }),
    written: status === 'archived' ? 'The concept was archived' : 'The concept was restored',
    failed: (cause) => status === 'archived' ? `Archive did not go through. ${reason(cause)}. Nothing changed.` : `Restore did not go through. ${addReason(cause)}. Nothing changed.`,
  });

  const promote = () => {
    if (!chosen) return;
    void run('promote', {
      write: async () => (await promoteConcept(chosen.id)).project,
      written: 'The mock project was created',
      failed: (cause) => `No project was opened. ${reason(cause)}. Nothing was charged.`,
      next: async (project) => {
        try {
          await onOpened(project);
        } catch (cause) {
          setError(`The mock project was created but did not open. ${reason(cause)}. It is in the project list.`);
          await reload('The mock project was created');
        }
      },
    });
  };

  const archivedCount = lists?.archived.length ?? 0;
  const errorBanner = error && (
    <div className="banner err" role="alert">
      <CrossIcon className="i size-[18px] text-red-text" />
      <span className="flex-1 text-13 text-fg-2">{error}</span>
    </div>
  );
  const benchEmpty = active.length === 0 && drafts.length === 0;

  return (
    <main className="flex-1 px-16 pt-10 pb-16 max-[1180px]:px-8">
      <div className="mx-auto max-w-[1312px] flex flex-col gap-8">
        <div className="flex flex-col gap-4">
          <Button variant="text" size="sm" className="self-start -ml-2" onClick={onBack}>Back to projects</Button>
          <div className="flex justify-between items-end gap-6 flex-wrap pb-6 border-b border-line">
            <div className="flex flex-col gap-2">
              <h1 className="serif text-32 font-normal tracking-[-0.02em]">Concept bench</h1>
              <p className="text-fg-2 text-16">Compare your own premises before opening a production project.</p>
            </div>
            {lists && (active.length > 0 || archivedCount > 0) && (
              <div role="group" aria-label="Show concepts" className="flex gap-2">
                {(['active', 'archived'] as const).map((value) => (
                  <button key={value} type="button" className="toggle" aria-pressed={filter === value} onClick={() => { setFilter(value); setError(undefined); }}>
                    {value === 'active' ? 'Active' : 'Archived'} <span className="num text-fg-3">{value === 'active' ? active.length : archivedCount}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>

        {load.status === 'loading' && <p className="text-fg-3 inline-flex items-center gap-2" role="status"><span className="spin" aria-hidden="true" />Loading concepts…</p>}
        {load.status === 'error' && (
          <div className="banner err" role="alert">
            <CrossIcon className="i size-[18px] text-red-text" />
            <div className="flex-1 flex flex-col gap-0.5">
              <span className="what">Concepts did not load.</span>
              <span className="text-12 text-fg-3">{load.message}. Your unsaved loglines are kept.</span>
            </div>
            <Button size="sm" onClick={() => { setLoad({ status: 'loading' }); void refresh(); }}>Try again</Button>
          </div>
        )}

        {/* outside the filtered views: after a committed save the stale list can still read as empty */}
        {refreshAlert}

        {lists && filter === 'archived' && (
          lists.archived.length === 0
            ? <p className="text-fg-3">No archived concepts. Archive a logline you are not pursuing; nothing is deleted.</p>
            : (
              <div className="flex flex-col gap-3">
                {/* above the list: with many archived rows, a note below it would sit off screen */}
                {room <= 0 && <p className="text-12 text-fg-3">{fullBench} to restore another.</p>}
                {errorBanner}
                <ConceptList concepts={lists.archived} renderStart={() => null} renderActions={(concept) => (
                  <Button variant="text" size="sm" busy={busy === `active:${concept.id}`} disabled={writing || room <= 0}
                    aria-label={`Restore ${concept.logline}`} onClick={() => setStatus(concept, 'active')}>Restore</Button>
                )} />
              </div>
            )
        )}

        {lists && filter === 'active' && benchEmpty && (
          <EmptyState title="Nothing on the bench yet">
            <p className="text-fg-3 max-w-[520px] -mt-4">
              Put up to {benchSize} of your loglines side by side: tropes, hook, cast size, length, and the most the fal first pass could cost.
              Open the strongest as a mock project. Paste several lines into one logline box to fill a row each.
              {archivedCount > 0 && ' Archived loglines wait under Archived.'}
            </p>
            <Button variant="primary" onClick={addDraft}>Add logline</Button>
          </EmptyState>
        )}

        {lists && filter === 'active' && !benchEmpty && (
          <div className="flex flex-col gap-6">
            {active.length > 0 && (
              <ConceptList concepts={active}
                renderStart={(concept) => (
                  <label className="pick" title="Select to promote">
                    <input className="sr-only" type="radio" name="promote" value={concept.id} checked={selected === concept.id}
                      onChange={() => setSelected(concept.id)} aria-label={`Select ${concept.logline}`} />
                    <span className="o" aria-hidden="true" />
                  </label>
                )}
                renderRow={(concept) => editing?.key === concept.id ? (
                  <fieldset disabled={writing} data-bench-editor className="m-0 p-0 border-0 min-w-0">
                    <DraftEditor draft={editing} showErrors={tried} autoFocus label="Edit concept" onChange={(patch) => setEditing({ ...editing, ...patch })}
                      actions={<>
                        <Button size="sm" busy={busy === `edit:${concept.id}`} onClick={saveEdit}>Save changes</Button>
                        <Button variant="text" size="sm" onClick={() => setEditing(undefined)}>Cancel</Button>
                      </>} />
                  </fieldset>
                ) : undefined}
                renderActions={(concept) => (
                  <>
                    <Button variant="text" size="sm" className="min-w-11" disabled={writing || editing !== undefined} aria-label={`Edit ${concept.logline}`}
                      onClick={() => { setEditing(fromConcept(concept)); setTried(false); }}>Edit</Button>
                    <Button variant="text" size="sm" busy={busy === `archived:${concept.id}`} disabled={writing} aria-label={`Archive ${concept.logline}`}
                      onClick={() => setStatus(concept, 'archived')}>Archive</Button>
                  </>
                )} />
            )}

            {drafts.length > 0 && (
              <fieldset disabled={writing} data-bench-editor className="m-0 p-0 border-0 min-w-0 flex flex-col">
                <legend className="text-13 font-medium text-fg-2 pb-3">New {drafts.length === 1 ? 'logline' : 'loglines'} <span className="text-fg-3 font-normal">· not saved yet</span></legend>
                <ul className="m-0 p-0 list-none border-t border-line">
                  {drafts.map((draft, index) => (
                    <li key={draft.key} className="py-6 border-b border-line">
                      <DraftEditor draft={draft} showErrors={tried} autoFocus={draft.key === focusKey} label={`New logline ${index + 1}`}
                        onChange={(patch) => changeDraft(draft.key, patch)} onPaste={(event) => pasteLines(draft.key, event)}
                        actions={<Button variant="text" size="sm" className="min-w-11" onClick={() => removeDraft(draft.key)}>Remove</Button>} />
                    </li>
                  ))}
                </ul>
              </fieldset>
            )}

            {note && <p className="text-12 text-fg-3" role="status">{note}</p>}
            {errorBanner}

            <div className="flex flex-wrap items-center gap-x-6 gap-y-4">
              <Button disabled={writing || room <= 0} onClick={addDraft}>Add logline</Button>
              <span className="text-12 text-fg-3 num">{room > 0 ? `${benchSize - room} of ${benchSize} on the bench` : `${fullBench} to add another.`}</span>
              <span className="flex-1" />
              {drafts.length > 0 ? (
                <>
                  <span className="text-12 text-fg-3">Save to compare estimates and promote.</span>
                  <Button variant="primary" busy={busy === 'save'} disabled={writing} onClick={save}>
                    Save {drafts.length === 1 ? 'logline' : `${drafts.length} loglines`}
                  </Button>
                </>
              ) : (
                <>
                  <span className="text-12 text-fg-3">{chosen ? 'The others stay on the bench.' : 'Select one concept to promote.'}</span>
                  <Button variant="primary" busy={busy === 'promote'} disabled={writing || !chosen || editing !== undefined} estimate="$0 · mock" onClick={promote}>
                    Promote selected to mock project
                  </Button>
                </>
              )}
            </div>
          </div>
        )}

        {lists && filter === 'active' && lists.promoted.length > 0 && (
          <section aria-labelledby="opened-h" className="flex flex-col gap-2 pt-6 border-t border-line">
            <h2 id="opened-h" className="text-13 font-medium text-fg-2">Opened as projects</h2>
            <ul className="m-0 p-0 list-none flex flex-col">
              {lists.promoted.map((concept) => (
                <li key={concept.id} className="flex items-center gap-4 min-h-11">
                  <span className="flex-1 min-w-0 ellip text-13 text-fg-3">{concept.logline}</span>
                  {concept.promotedProjectId && <Link href={stagePath(concept.promotedProjectId, 'story')} className="text-13 text-fg-2 underline underline-offset-4 inline-flex items-center min-h-11">Open project</Link>}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>
    </main>
  );
}

// tailwind reads class names from source, so the wide variants are written out in full
const track = 'grid-cols-[44px_minmax(0,1fr)] gap-x-4 min-[1181px]:grid-cols-[44px_minmax(0,2.4fr)_minmax(0,1.2fr)_64px_112px_136px_136px]';

type ListProps = {
  concepts: Concept[];
  renderStart: (concept: Concept) => ReactNode;
  /** Replaces a row's comparison cells, e.g. with an edit form. */
  renderRow?: (concept: Concept) => ReactNode | undefined;
  renderActions: (concept: Concept) => ReactNode;
};

/** Saved concepts as a ruled comparison: one row each, the same facts in the same columns. */
function ConceptList({ concepts, renderStart, renderRow, renderActions }: ListProps) {
  return (
    <div>
      <div aria-hidden="true" className={`hidden min-[1181px]:grid ${track} pb-3 text-12 text-fg-3 border-b border-line`}>
        <span />
        <span>Logline · hook</span>
        <span>Tropes</span>
        <span>Length</span>
        <span>Cast · places</span>
        <span>fal first pass</span>
        <span />
      </div>
      <ul className="m-0 p-0 list-none">
        {concepts.map((concept) => {
          const replaced = renderRow?.(concept);
          return (
            <li key={concept.id} aria-label={concept.logline} className={`grid ${track} items-start py-4 border-b border-line has-[input[type=radio]:checked]:bg-ink-1`}>
              <div className="flex justify-center -mt-2.5">{renderStart(concept)}</div>
              {replaced ? <div className="col-span-1 min-[1181px]:col-span-6">{replaced}</div> : (
                <>
                  <div className="flex flex-col gap-1.5 min-w-0">
                    <span className="serif text-[17px]/6">{concept.logline}</span>
                    {concept.hookSentence
                      ? <span className="text-13 text-fg-2"><span className="text-fg-3">Hook </span>“{concept.hookSentence}”</span>
                      : <span className="text-12 text-fg-3">No hook sentence</span>}
                  </div>
                  <div className="col-start-2 grid grid-cols-[minmax(0,1fr)_64px_112px_minmax(0,1fr)] gap-x-6 mt-3 min-[1181px]:contents">
                    <Fact label="Tropes">{concept.tropes.length ? concept.tropes.join(', ') : <span className="text-fg-3">—</span>}</Fact>
                    <Fact label="Length"><span className="num">{concept.targetSeconds} s</span></Fact>
                    <Fact label="Cast · places">
                      <span className="num">{concept.castCount ?? '—'} cast · {concept.locationCount ?? '—'} {concept.locationCount === 1 ? 'place' : 'places'}</span>
                    </Fact>
                    <Fact label="fal first pass">
                      {concept.estimatedFirstEpisodeUsdMicros === null
                        ? <span className="text-12 text-fg-3">Add a cast count to estimate</span>
                        : <span className="num" title={concept.estimateBasis ? `${concept.estimateBasis.castCount} cast, up to ${concept.estimateBasis.maxShots} shots, ${concept.estimateBasis.targetSeconds} s` : undefined}>
                          up to {usd(concept.estimatedFirstEpisodeUsdMicros)}
                        </span>}
                    </Fact>
                  </div>
                  <div className="col-start-2 flex gap-2 mt-2 -ml-2 min-[1181px]:col-start-auto min-[1181px]:ml-0 min-[1181px]:-mt-1.5 min-[1181px]:justify-end">{renderActions(concept)}</div>
                </>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 min-w-0 text-13 text-fg-2">
      <span className="text-12 text-fg-3 min-[1181px]:sr-only">{label}</span>
      <span>{children}</span>
    </div>
  );
}

const durations = [30, 45, 60];

type EditorProps = {
  draft: Draft;
  label: string;
  showErrors: boolean;
  autoFocus: boolean;
  onChange: (patch: Partial<Draft>) => void;
  onPaste?: (event: ClipboardEvent<HTMLTextAreaElement>) => void;
  actions: ReactNode;
};

/** The fields of one concept: a new row, or a saved one being edited. */
function DraftEditor({ draft, label, showErrors, autoFocus, onChange, onPaste, actions }: EditorProps) {
  const errors = showErrors ? draftErrors(draft) : undefined;
  const toggleTrope = (trope: string) => onChange({ tropes: draft.tropes.includes(trope) ? draft.tropes.filter((t) => t !== trope) : [...draft.tropes, trope] });
  return (
    <div role="group" aria-label={label} className="grid grid-cols-2 gap-x-10 gap-y-5 max-[1180px]:grid-cols-1">
      <div className="flex flex-col gap-5 min-w-0">
        <Field label="Logline" error={errors?.logline}>
          {(control) => <textarea {...control} autoFocus={autoFocus} className="input lg min-h-[84px]" rows={2} value={draft.logline}
            onChange={(event) => onChange({ logline: event.target.value })} onPaste={onPaste} placeholder="A ... who wants ... must ... before ..." />}
        </Field>
        <Field label="Hook sentence" aside="optional" help="The line that stops the scroll in the first 3 seconds.">
          {(control) => <input {...control} className="input" maxLength={2000} value={draft.hookSentence} onChange={(event) => onChange({ hookSentence: event.target.value })} />}
        </Field>
      </div>
      <div className="flex flex-col gap-5 min-w-0">
        <Field label="Tropes" aside="optional" group>
          {() => (
            <div className="flex flex-wrap gap-x-2 gap-y-3">
              {tropeOptions.map((trope) => (
                <button key={trope} type="button" className="toggle" aria-pressed={draft.tropes.includes(trope)} onClick={() => toggleTrope(trope)}>
                  {draft.tropes.includes(trope) && <CheckIcon />}{trope}
                </button>
              ))}
            </div>
          )}
        </Field>
        <div className="flex flex-wrap gap-x-6 gap-y-5 items-start">
          <Field label="Length" group>
            {() => (
              <div className="seg">
                {durations.map((seconds) => (
                  <label key={seconds}><input className="sr-only" type="radio" name={`target-${draft.key}`} value={seconds} checked={draft.targetSeconds === seconds}
                    onChange={() => onChange({ targetSeconds: seconds })} />{seconds} s</label>
                ))}
              </div>
            )}
          </Field>
          <CountField label="Cast" value={draft.castCount} max={30} error={errors?.castCount} onChange={(castCount) => onChange({ castCount })} />
          <CountField label="Places" value={draft.locationCount} max={50} error={errors?.locationCount} onChange={(locationCount) => onChange({ locationCount })} />
        </div>
      </div>
      <div className="col-span-full flex gap-2 -ml-2">{actions}</div>
    </div>
  );
}

function CountField({ label, value, max, error, onChange }: { label: string; value: string; max: number; error?: string; onChange: (value: string) => void }) {
  return (
    <div className="w-[112px]">
      <Field label={label} aside="optional" error={error}>
        {(control) => <input {...control} className="input num" type="number" inputMode="numeric" min={1} max={max} step={1} value={value}
          onChange={(event) => onChange(event.target.value)} />}
      </Field>
    </div>
  );
}
