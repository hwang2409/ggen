import { effectiveStyle } from '../../../shared/style';
import { useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import { captionField, DOCUMENT_TEXT_MAX, PROP_STATE_MAX, readableCaption, SHOT_END_STATE_MAX, type BibleInput, type ScriptInput, type ShotListInput } from '../../../shared';
import { DEFAULT_MOTION_PROMPT, SHOT_COUNT_FLOOR, SHOT_COUNT_MAX } from '../../../shared/shot-limits';
import { propStateAt } from '../../../shared/prop-frame';
import { DocField } from '../../ui/DocField';
import { AlertIcon, CheckIcon, CrossIcon } from '../../ui/icons';
import { Chip, initials, Tag } from '../../ui/Tag';
import { splitDialogue, subtitleMax, type CheckLine, type Issues, type Jump } from './validate';

/** DOM id of the control for a validation path, so a failed save can focus it. */
export const fieldId = (path: string) => `doc-${path.replace(/\./g, '-')}`;
/** DOM id of a document section, for the rail's jump links. */
export const sectionId = (key: string) => `sec-${key}`;
/** DOM id of one shot's row in the shot list, so a link from the board can scroll to it and focus it. */
export const shotRowId = (ordinal: number) => sectionId(`shot-${ordinal}`);

type Props<T> = {
  content: T;
  /** The stored version, to mark edited blocks in the margin. */
  saved: T;
  /** Issues to show now (touched fields, or all after a save or approve attempt). */
  issues: Issues;
  onChange: (next: T) => void;
  onTouch: (path: string) => void;
  /** Title block label, e.g. "Episode 1 · 44 s target · from bible v3". */
  label: string;
  disabled?: boolean;
  /** An old version on view: it reads as text, with no edit controls, until it is restored as a new version. */
  readOnly?: boolean;
};

function useEditor<T>({ content, issues, onChange, onTouch, disabled, readOnly }: Props<T>) {
  const edit = (change: (draft: T) => void) => {
    const next = structuredClone(content);
    change(next);
    onChange(next);
  };
  const field = (path: string, label: string, value: string, set: (draft: T, value: string) => void, more: Partial<Parameters<typeof DocField>[0]> = {}) => (
    <DocField id={fieldId(path)} label={label} value={value} error={issues[path]} onBlur={() => onTouch(path)}
      onValue={(v) => edit((draft) => set(draft, v))} disabled={disabled} readOnly={readOnly} {...more} />
  );
  return { edit, field };
}

const paperButton = "min-h-[var(--target)] rounded-[var(--r-1)] border border-paper-line px-3 text-12 text-on-paper hover:bg-paper-2 disabled:opacity-50";

const lines = (items: string[]) => items.join('\n');
const fromLines = (value: string) => value.split('\n');
const counter = (value = '') => `${value.trim().length} / ${subtitleMax}`;
const edited = (a: unknown, b: unknown) => (JSON.stringify(a) === JSON.stringify(b) ? null : <span className="proof">edited</span>);

/** Focuses a field after the edit that created or removed its row has rendered. */
const focusField = (path: string) => document.getElementById(fieldId(path))?.focus();

/** The right margin of a beat or shot row: "Add after" and "Remove" on the row's first line, always visible, then the "edited" mark below them. */
function RowSide({ mark, noun, n, onAdd, onRemove, addDisabled, removeDisabled, readOnly }: {
  mark: ReactNode; noun: string; n: string; onAdd: () => void; onRemove: () => void; addDisabled: boolean; removeDisabled: boolean; readOnly?: boolean;
}) {
  return (
    <div className="row-side">
      {!readOnly && <>
        <button type="button" className="row-act" aria-label={`Add a ${noun} after ${noun} ${n}`} disabled={addDisabled} onClick={onAdd}>Add after</button>
        <button type="button" className="row-act" aria-label={`Remove ${noun} ${n}`} disabled={removeDisabled} onClick={onRemove}>Remove</button>
      </>}
      {mark}
    </div>
  );
}

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return <section id={sectionId(id)} className="doc-sec" aria-label={title}><h3 className="doc-label">{title}</h3>{children}</section>;
}

export function BibleDoc(props: Props<BibleInput> & { styleActions?: ReactNode }) {
  const { content: bible, label } = props;
  const { edit, field } = useEditor(props);
  const propsList = bible.props ?? [];
  const addProp = () => edit((d) => {
    const used = new Set([...d.characters, ...(d.props ?? [])].map((subject) => subject.slug));
    let n = 1;
    while (used.has(`prop-${n}`)) n += 1;
    (d.props ??= []).push({ name: '', slug: `prop-${n}`, description: '' });
  });
  const style = bible.visualRules.style;
  const { mode, brief: renderBrief } = effectiveStyle(bible.visualRules);
  const brief: NonNullable<typeof style>['brief'] = mode === 'anime' ? style?.brief ?? renderBrief : undefined;
  return (
    <>
      <div className="flex flex-col gap-2">
        <span className="doc-label">{label}</span>
        <h2 className="serif text-32 font-normal tracking-[-0.01em]">Series guide</h2>
      </div>
      <Section id="style" title="Visual style">
        <div className="flex flex-col gap-1 min-w-0">
          <p className="text-16 font-semibold">{mode === 'anime' ? 'Anime' : 'Photoreal'}</p>
          <p className="text-13 [overflow-wrap:anywhere]">{style?.reference ? <>Reference: <strong>{style.reference}</strong> (title only)</> : mode === 'anime' ? 'Built-in anime style' : 'Uses the palette, lens and light below.'}</p>
          {style?.status === 'unrecognized' && <p className="text-13" role="status">Show not recognized. The draft started with the built-in anime brief.</p>}
        </div>
        {brief && <div className="grid grid-cols-2 gap-x-5 gap-y-3 max-[699px]:grid-cols-1">
          {([
            ['linework', 'Linework'], ['shading', 'Shading'], ['characterDesign', 'Character design'], ['framing', 'Framing'],
            ['namingConventions', 'Naming and language'], ['worldConventions', 'Setting and era'], ['castConventions', 'Cast archetypes'],
          ] as const).map(([key, caption]) => {
            const value = brief[key];
            return value === undefined ? null : <div key={key} className="min-w-0">
              {field(`visualRules.style.brief.${key}`, caption, value, (d, v) => {
                d.visualRules.style = { ...style, mode, brief: { ...brief, [key]: v } };
              }, { showLabel: true, maxLength: 300, className: '[&_textarea]:max-[699px]:!text-16' })}
            </div>;
          })}
        </div>}
        {props.styleActions}
      </Section>
      <Section id="premise" title="Premise">
        {field('premise', 'Premise', bible.premise, (d, v) => { d.premise = v; }, { look: 'lede' })}
        <div className="grid grid-cols-2 gap-6">
          {field('genre', 'Genre', bible.genre, (d, v) => { d.genre = v; }, { showLabel: true, look: 'small' })}
          {field('tropes', 'Tropes, comma separated', bible.tropes.join(', '), (d, v) => { d.tropes = v.split(/,\s*/); }, { showLabel: true, look: 'small' })}
        </div>
      </Section>
      <Section id="characters" title={`Characters · ${bible.characters.length}`}>
        {bible.characters.map((c, i) => (
          <div key={c.slug} className="flex flex-col gap-1">
            <div className="flex items-center gap-3"><Chip label={initials(c.name)} index={i} />{field(`characters.${i}.name`, `Character ${i + 1} name`, c.name, (d, v) => { d.characters[i].name = v; }, { look: 'heading', className: 'flex-1' })}</div>
            <div className="pl-8 flex flex-col gap-1">
              {field(`characters.${i}.role`, `${c.name} role`, c.role, (d, v) => { d.characters[i].role = v; }, { look: 'small' })}
              {field(`characters.${i}.wardrobe`, `${c.name} wardrobe`, c.wardrobe, (d, v) => { d.characters[i].wardrobe = v; }, { caption: 'Wardrobe', look: 'small' })}
              {field(`characters.${i}.identityRules`, `${c.name} identity rules, one per line`, lines(c.identityRules), (d, v) => { d.characters[i].identityRules = fromLines(v); }, { caption: 'Identity rules, one per line', look: 'small' })}
            </div>
          </div>
        ))}
      </Section>
      <Section id="props" title={`Props · ${propsList.length}`}>
        {propsList.map((prop, i) => (
          <div key={i} className="flex flex-col gap-1">
            <div className="flex items-center gap-3">
              <Chip label={initials(prop.name) || `P${i + 1}`} />
              {field(`props.${i}.name`, `Prop ${i + 1} name`, prop.name, (d, v) => { d.props![i].name = v; }, { look: 'heading', className: 'flex-1', placeholder: 'Prop name' })}
              {!props.readOnly && <button type="button" className={paperButton} aria-label={`Remove prop ${i + 1}${prop.name ? `: ${prop.name}` : ''}`}
                disabled={props.disabled} onClick={() => edit((d) => { d.props!.splice(i, 1); })}>Remove</button>}
            </div>
            <div className="pl-8 flex flex-col gap-1">
              {field(`props.${i}.description`, `Prop ${i + 1} description`, prop.description, (d, v) => { d.props![i].description = v; }, { caption: 'Description', look: 'small' })}
              {field(`props.${i}.neutralAppearance`, `Prop ${i + 1} neutral appearance`, prop.neutralAppearance ?? '', (d, v) => {
                if (v.trim()) d.props[i].neutralAppearance = v;
                else delete d.props[i].neutralAppearance;
              }, { caption: 'Neutral appearance', look: 'small', placeholder: 'Shape, materials, colors and markings before any change', maxLength: DOCUMENT_TEXT_MAX })}
            </div>
          </div>
        ))}
        {!props.readOnly && <button type="button" className={`${paperButton} self-start`} disabled={props.disabled || propsList.length >= 5} onClick={addProp}>Add prop</button>}
      </Section>
      <Section id="locations" title={`Locations · ${bible.locations.length}`}>
        {bible.locations.map((l, i) => (
          <div key={l.slug} className="flex items-start gap-3">
            <span className="mt-2.5"><Chip label={`L${i + 1}`} /></span>
            <div className="flex-1 min-w-0">
              {field(`locations.${i}.name`, `Location ${i + 1} name`, l.name, (d, v) => { d.locations[i].name = v; })}
              {field(`locations.${i}.description`, `${l.name} description`, l.description, (d, v) => { d.locations[i].description = v; }, { look: 'small' })}
            </div>
          </div>
        ))}
      </Section>
      <Section id="visual-rules" title="Visual rules · 9:16">
        <div className="grid grid-cols-2 gap-6">
          {field('visualRules.palette', 'Palette, one per line', lines(bible.visualRules.palette), (d, v) => { d.visualRules.palette = fromLines(v); }, { showLabel: true, look: 'small' })}
          {field('visualRules.lensLighting', 'Lens and light, one per line', lines(bible.visualRules.lensLighting), (d, v) => { d.visualRules.lensLighting = fromLines(v); }, { showLabel: true, look: 'small' })}
        </div>
        {field('continuityNotes', 'Continuity notes, one per line', lines(bible.continuityNotes), (d, v) => { d.continuityNotes = fromLines(v); }, { showLabel: true, look: 'small' })}
      </Section>
      <Section id="promises" title="Promises to pay off">
        {field('promises', 'Promises, one per line', lines(bible.promises), (d, v) => { d.promises = fromLines(v); }, { look: 'small' })}
        {field('relationships', 'Relationships, one per line', lines(bible.relationships), (d, v) => { d.relationships = fromLines(v); }, { showLabel: true, look: 'small' })}
      </Section>
    </>
  );
}

export function ScriptDoc(props: Props<ScriptInput>) {
  const { content: script, saved, label } = props;
  const { edit, field } = useEditor(props);
  const memory = script.memory;
  const stateChanges = memory?.stateChanges ?? [];
  const editMemory = (d: ScriptInput, change: (next: NonNullable<ScriptInput['memory']>) => void) => {
    const next = d.memory ?? { happened: [], openThreads: [], stateChanges: [] };
    change(next);
    if (next.happened.some(Boolean) || next.openThreads.some(Boolean) || next.stateChanges.length > 0) d.memory = next;
    else delete d.memory;
  };
  const addStateChange = () => edit((d) => editMemory(d, (m) => { m.stateChanges.push({ slug: '', state: '' }); }));
  const addBeat = (i: number) => {
    flushSync(() => edit((d) => { d.beats.splice(i + 1, 0, { visual: '' }); }));
    focusField(`beats.${i + 1}.visual`);
  };
  const removeBeat = (i: number) => {
    flushSync(() => edit((d) => { d.beats.splice(i, 1); }));
    focusField(`beats.${Math.min(i, script.beats.length - 2)}.visual`);
  };
  const tagNote = (tag: string, fallback: string) => (/^(hook|cliffhanger)$/i.test(tag.trim()) ? fallback : tag);
  return (
    <>
      <div className="flex flex-col gap-2">
        <span className="doc-label">{label}</span>
        {field('title', 'Episode title', script.title, (d, v) => { d.title = v; }, { look: 'title' })}
        <div className="grid grid-cols-2 gap-x-6 gap-y-2 max-[699px]:grid-cols-1 [&_textarea]:max-[699px]:!text-16">
          {field('question', 'Episode question', script.question ?? '', (d, v) => {
            if (v) d.question = v;
            else delete d.question;
          }, { showLabel: true, look: 'small', maxLength: 300, placeholder: 'What question does this episode answer?' })}
          <div className="flex items-start min-w-0">
            {field('payoff.text', 'Payoff', script.payoff?.text ?? '', (d, v) => {
              if (v) d.payoff = { text: v, tag: d.payoff?.tag ?? 'payoff' };
              else delete d.payoff;
            }, { showLabel: true, look: 'small', className: 'flex-1', placeholder: 'How does this episode answer it?' })}
            {edited(script.payoff, saved.payoff)}
          </div>
        </div>
      </div>
      <section id={sectionId('hook')} className="flex flex-col gap-4 scroll-mt-[96px]" aria-label="Hook">
        <div className="flex items-center gap-3"><Tag kind="hook" /><span className="text-13 text-on-paper-2">{tagNote(script.hook.tag, 'first conflict in frame one')}</span></div>
        <div className="doc-row">
          <span className="n" aria-hidden="true">00</span>
          {field('hook.text', 'Hook', script.hook.text, (d, v) => { d.hook.text = v; })}
          {edited(script.hook, saved.hook)}
        </div>
      </section>
      <Section id="beats" title="Beats">
        {script.beats.map((beat, i) => {
          const dialogue = beat.dialogue === undefined ? undefined : splitDialogue(beat.dialogue);
          const n = String(i + 1).padStart(2, '0');
          return (
            <div key={i} className="doc-row">
              <span className="n">{n}</span>
              <div className="flex flex-col gap-1 min-w-0">
                {field(`beats.${i}.visual`, `Beat ${n} action`, beat.visual, (d, v) => { d.beats[i].visual = v; })}
                {dialogue && (
                  <>
                    {dialogue.speaker && <span className="speaker" aria-hidden="true">{dialogue.speaker}</span>}
                    {field(`beats.${i}.dialogue`, `Beat ${n} line${dialogue.speaker ? `, ${dialogue.speaker}` : ''}`, dialogue.line,
                      (d, v) => { d.beats[i].dialogue = dialogue.speaker ? `${dialogue.speaker}: ${v}` : v; }, { look: 'line' })}
                  </>
                )}
                {beat.caption !== undefined && field(`beats.${i}.caption`, `Beat ${n} caption`, beat.caption, (d, v) => { d.beats[i].caption = v; }, { look: 'small', showLabel: true, aside: counter(beat.caption) })}
              </div>
              {/* a beat that only moved up after a removal is not marked edited */}
              <RowSide mark={saved.beats.some((b) => JSON.stringify(b) === JSON.stringify(beat)) ? null : edited(beat, null)} noun="beat" n={n} readOnly={props.readOnly}
                onAdd={() => addBeat(i)} onRemove={() => removeBeat(i)} addDisabled={Boolean(props.disabled) || script.beats.length >= 100} removeDisabled={Boolean(props.disabled) || script.beats.length <= 1} />
            </div>
          );
        })}
      </Section>
      <Section id="cliffhanger" title="Cliffhanger">
        <div className="flex items-center gap-3"><Tag kind="cliffhanger" /><span className="text-13 text-on-paper-2">{tagNote(script.cliffhanger.tag, 'last frame, unresolved')}</span></div>
        <div className="doc-row">
          <span className="n" aria-hidden="true">{String(script.beats.length + 1).padStart(2, '0')}</span>
          {field('cliffhanger.text', 'Cliffhanger', script.cliffhanger.text, (d, v) => { d.cliffhanger.text = v; })}
          {edited(script.cliffhanger, saved.cliffhanger)}
        </div>
      </Section>
      <details className="prompts border-t border-paper-line pt-2">
        <summary className="max-w-full min-h-[var(--target)] content-center">
          <strong className="font-semibold text-on-paper">Series memory</strong>
          <span className="ml-2">Events {memory?.happened.filter((line) => line.trim()).length ?? 0} · Threads {memory?.openThreads.filter((line) => line.trim()).length ?? 0} · State changes {stateChanges.length}</span>
        </summary>
        <div className="flex flex-col gap-4 pt-2 [&_textarea]:max-[699px]:!text-16">
          {field('memory.happened', 'What happened, one per line', lines(memory?.happened ?? []), (d, v) => {
            editMemory(d, (m) => { m.happened = fromLines(v); });
          }, { showLabel: true, look: 'small', placeholder: 'One settled event per line (1–3 lines)' })}
          {field('memory.openThreads', 'Open threads, one per line', lines(memory?.openThreads ?? []), (d, v) => {
            editMemory(d, (m) => { m.openThreads = fromLines(v); });
          }, { showLabel: true, look: 'small', placeholder: 'Unresolved questions after this episode (up to 6 lines)' })}
          <div className="flex flex-col gap-2 min-w-0">
            <span className="doc-label">Character state changes · {stateChanges.length}</span>
            {props.issues['memory.stateChanges'] && <div id={`${fieldId('memory.stateChanges')}-error`} className="derr !mt-0"><CrossIcon /><span>{props.issues['memory.stateChanges']}</span></div>}
            {stateChanges.map((change, i) => (
              <div key={i} className="grid grid-cols-[minmax(0,1fr)_minmax(0,2fr)_auto] max-[699px]:grid-cols-1 gap-2 items-start min-w-0">
                {field(`memory.stateChanges.${i}.slug`, `State change ${i + 1} character slug`, change.slug, (d, v) => {
                  editMemory(d, (m) => { m.stateChanges[i].slug = v; });
                }, { showLabel: true, caption: 'Character slug', look: 'small', maxLength: 100, placeholder: 'character-slug' })}
                {field(`memory.stateChanges.${i}.state`, `State change ${i + 1} state`, change.state, (d, v) => {
                  editMemory(d, (m) => { m.stateChanges[i].state = v; });
                }, { showLabel: true, caption: 'State', look: 'small', maxLength: 200, placeholder: 'New state after this episode' })}
                {!props.readOnly && <button type="button" className={`${paperButton} self-end`} aria-label={`Remove state change ${i + 1}`}
                  disabled={props.disabled} onClick={() => edit((d) => editMemory(d, (m) => { m.stateChanges.splice(i, 1); }))}>Remove</button>}
              </div>
            ))}
            {!props.readOnly && <button type="button" className={`${paperButton} self-start`} disabled={props.disabled || stateChanges.length >= 10} onClick={addStateChange}>Add state change</button>}
          </div>
        </div>
      </details>
    </>
  );
}

type ShotListProps = Props<ShotListInput> & {
  cast: { slug: string; name: string }[];
  propsList: { slug: string; name: string }[];
  locations: { slug: string; name: string }[];
  /** Ordinal of the one shot being edited: the other shots collapse to one line each. `null` shows every shot. */
  focus: number | null;
  /** The project's episode length; the shot durations should add up to it. */
  targetSeconds: number;
};

/**
 * A new shot after shot n: it takes n + 1 and the shots after it move up one number. The number is only the position; each shot
 * keeps its key, so the others keep their keyframes and clips. Its image prompt follows its action until the user edits it, and
 * its motion prompt is the writer's default, so the action is the one field the user must write. Its continuity names no number,
 * so a later renumber cannot point it at the wrong shot.
 */
export function addShotAfter(shots: ShotListInput['shots'], i: number): ShotListInput['shots'] {
  const next = structuredClone(shots);
  const before = next[i];
  const ordinal = i + 2;
  // a typical length, so a normal line passes the reading-speed check; the schema keeps durations whole seconds
  const lengths = shots.map((shot) => shot.durationSeconds).sort((a, b) => a - b);
  next.splice(i + 1, 0, {
    ordinal, durationSeconds: lengths[Math.floor(lengths.length / 2)] ?? 4, castSlugs: [...before.castSlugs], propSlugs: [...(before.propSlugs ?? [])], locationSlug: before.locationSlug,
    ...(before.propStates?.length ? { propStates: before.propStates.map(({ slug }) => ({ slug, state: propStateAt(before, slug, 'closing')!.state })) } : {}),
    framing: before.framing, action: '', continuityNotes: 'Continues from the previous shot.', imagePrompt: '', motionPrompt: DEFAULT_MOTION_PROMPT,
  });
  next.forEach((shot, index) => { shot.ordinal = index + 1; });
  return next;
}

/** What the shot count and durations break, in words that say what to change; empty when nothing does. */
export function shotListRules(shots: ShotListInput['shots'], targetSeconds: number): string[] {
  const total = shots.reduce((sum, s) => sum + (Number(s.durationSeconds) || 0), 0);
  const rules: string[] = [];
  if (shots.length <= SHOT_COUNT_FLOOR) rules.push(`${SHOT_COUNT_FLOOR} shots is the fewest a shot list can have. Add a shot before you remove another.`);
  if (shots.length >= SHOT_COUNT_MAX) rules.push(`${SHOT_COUNT_MAX} shots is the most a shot list can have. Remove a shot before you add another.`);
  const off = Math.round((total - targetSeconds) * 10) / 10;
  if (off < 0) rules.push(`${-off} s under the ${targetSeconds} s target. Lengthen a shot or add one to match it.`);
  if (off > 0) rules.push(`${off} s over the ${targetSeconds} s target. Shorten a shot or remove one to match it.`);
  return rules;
}

function setPropState(shot: ShotListInput['shots'][number], slug: string, state: string, endState?: string) {
  const states = shot.propStates ?? [];
  const index = states.findIndex((entry) => entry.slug === slug);
  if (!state.trim() && !endState?.trim()) {
    if (index >= 0) states.splice(index, 1);
    if (!states.length) delete shot.propStates;
    return;
  }
  const entry = { slug, state, ...(endState?.trim() ? { endState } : {}) };
  if (index >= 0) states[index] = entry;
  else shot.propStates = [...states, entry];
}

export function ShotListDoc(props: ShotListProps) {
  const { content, saved, label, cast, propsList, locations, focus, targetSeconds } = props;
  const { edit, field } = useEditor(props);
  // collapsed shots the user opened by hand; a shot with a shown issue never collapses, so a failed save can focus it
  const [opened, setOpened] = useState<Set<number>>(new Set());
  const collapsed = (ordinal: number, i: number) => focus !== null && ordinal !== focus && !opened.has(ordinal)
    && !Object.keys(props.issues).some((path) => path.startsWith(`shots.${i}.`));
  const open = (ordinal: number, i: number) => {
    flushSync(() => setOpened((all) => new Set(all).add(ordinal)));
    document.getElementById(fieldId(`shots.${i}.action`))?.focus();
  };
  const total = content.shots.reduce((sum, s) => sum + (Number(s.durationSeconds) || 0), 0);
  const rules = props.readOnly ? [] : shotListRules(content.shots, targetSeconds);
  // the stored shot with the same key (in a version without keys: the same content, else the same number); its number alone is no edit
  const unplaced = (shot: ShotListInput['shots'][number]) => ({ ...shot, ordinal: 0 });
  const savedShot = (shot: ShotListInput['shots'][number]) => (shot.shotKey ? saved.shots.find((s) => s.shotKey === shot.shotKey)
    : saved.shots.find((s) => !s.shotKey && JSON.stringify(unplaced(s)) === JSON.stringify(unplaced(shot))) ?? saved.shots.find((s) => s.ordinal === shot.ordinal));
  const editedShot = (shot: ShotListInput['shots'][number]) => { const before = savedShot(shot); return edited(unplaced(shot), before && unplaced(before)); };
  const addShot = (i: number) => {
    const ordinal = content.shots[i].ordinal + 1;
    flushSync(() => {
      props.onChange({ ...content, shots: addShotAfter(content.shots, i) });
      setOpened((all) => new Set(all).add(ordinal));
    });
    focusField(`shots.${i + 1}.action`);
  };
  const removeShot = (i: number) => {
    flushSync(() => edit((d) => { d.shots.splice(i, 1); d.shots.forEach((shot, index) => { shot.ordinal = index + 1; }); }));
    focusField(`shots.${Math.min(i, content.shots.length - 2)}.action`);
  };
  return (
    <>
      <div className="flex flex-col gap-2">
        <span className="doc-label">{label}</span>
        <h2 className="serif text-32 font-normal tracking-[-0.01em]">Shot list</h2>
        <span className="text-13 text-on-paper-2 num">{content.shots.length} shots · {total.toFixed(1)} s of {targetSeconds} s · clips are 2–5 s</span>
        {rules.length > 0 && <ul className="text-13 text-on-paper-2 flex flex-col gap-1" aria-live="polite" aria-label="Shot list length">
          {rules.map((rule) => <li key={rule} className="flex items-start gap-1.5"><AlertIcon className="i size-3.5 mt-[3px] flex-none text-amber-on-paper" />{rule}</li>)}
        </ul>}
      </div>
      <Section id="shots" title="Shots, in timeline order">
        {content.shots.map((shot, i) => {
          const n = String(shot.ordinal).padStart(2, '0');
          const location = locations.findIndex((l) => l.slug === shot.locationSlug);
          if (collapsed(shot.ordinal, i)) {
            return (
              <div key={shot.shotKey ?? shot.ordinal} className="doc-row shot-row -my-2.5" aria-label={`Shot ${n}`} role="group">
                <span className="n !leading-[44px]">{n}</span>
                <button type="button" className="min-h-[var(--target)] min-w-0 flex items-center gap-4 rounded-[var(--r-1)] text-left text-13 text-on-paper-2 hover:text-on-paper transition-colors"
                  onClick={() => open(shot.ordinal, i)}>
                  <span className="truncate">{shot.action}</span>
                  <span className="num ml-auto flex-none">{shot.durationSeconds} s</span>
                </button>
                {editedShot(shot)}
              </div>
            );
          }
          const focused = shot.ordinal === focus;
          const lineField = captionField(shot) ?? 'subtitle';
          return (
            <div key={shot.shotKey ?? shot.ordinal} id={shotRowId(shot.ordinal)} tabIndex={focused ? -1 : undefined} className="doc-row shot-row scroll-mt-[calc(var(--topbar-h)+68px)] focus-visible:shadow-none" aria-label={`Shot ${n}`} role="group">
              <span className="n">{n}</span>
              <div className="flex flex-col gap-1 min-w-0">
                <div className="flex items-center gap-3 flex-wrap text-12 text-on-paper-2">
                  <label className="inline-flex items-center gap-1.5">
                    <span className="sr-only">Shot {n} duration in seconds</span>
                    <input id={fieldId(`shots.${i}.durationSeconds`)} type="number" min={2} max={5} step={1} value={shot.durationSeconds} readOnly={props.readOnly}
                      aria-invalid={Boolean(props.issues[`shots.${i}.durationSeconds`])} aria-describedby={props.issues[`shots.${i}.durationSeconds`] ? `${fieldId(`shots.${i}.durationSeconds`)}-error` : undefined}
                      onBlur={() => props.onTouch(`shots.${i}.durationSeconds`)}
                      onChange={(e) => { const next = structuredClone(content); next.shots[i].durationSeconds = e.target.valueAsNumber; props.onChange(next); }}
                      className="dfield small num !w-16 !m-0 min-[700px]:!min-h-8 !py-1 text-center bg-paper-2" />
                    <span aria-hidden="true">s</span>
                  </label>
                  <span>{shot.framing}</span>
                  {location >= 0 && <span className="inline-flex items-center gap-1.5"><Chip label={`L${location + 1}`} />{locations[location].name}</span>}
                  <span className="inline-flex gap-1 ml-auto max-[699px]:flex-wrap max-[699px]:min-w-0">
                    {shot.castSlugs.map((slug) => {
                      const c = cast.findIndex((x) => x.slug === slug);
                      return <Chip key={slug} label={c >= 0 ? initials(cast[c].name) : slug} index={c >= 0 ? c : undefined} title={cast[c]?.name} />;
                    })}
                  </span>
                </div>
                {propsList.length > 0 && (
                  <div role="group" aria-label="Props in frame" className="flex items-center gap-1.5 flex-wrap">
                    <span className="doc-label mr-1" aria-hidden="true">Props in frame</span>
                    {propsList.map(({ slug, name }) => {
                      const inShot = shot.propSlugs?.includes(slug) ?? false;
                      return <button key={slug} type="button" className={`${paperButton} inline-flex items-center gap-1.5 min-w-[var(--target)] max-w-full aria-pressed:bg-on-paper aria-pressed:text-paper`}
                        aria-pressed={inShot} aria-label={`Shot ${n}: ${name} prop`} disabled={props.readOnly || (!inShot && (shot.propSlugs?.length ?? 0) >= 5)}
                        onClick={() => edit((d) => {
                          const slugs = d.shots[i].propSlugs ?? [];
                          d.shots[i].propSlugs = inShot ? slugs.filter((s) => s !== slug) : [...slugs, slug];
                          if (inShot) setPropState(d.shots[i], slug, '');
                        })}>{inShot && <CheckIcon />}{name}</button>;
                    })}
                  </div>
                )}
                {propsList.filter(({ slug }) => shot.propSlugs?.includes(slug)).map(({ slug, name }) => {
                  const current = shot.propStates?.find((entry) => entry.slug === slug);
                  const path = `shots.${i}.propStates.${slug}`;
                  return <div key={slug} className="flex flex-col gap-1">
                    {field(path, `Shot ${n}: ${name} state`, current?.state ?? '',
                      (d, v) => setPropState(d.shots[i], slug, v, current?.endState),
                      { look: 'small', caption: `${name} before`, placeholder: 'Optional · e.g. unlit', maxLength: PROP_STATE_MAX })}
                    {current && (!props.readOnly || current.endState) && field(`${path}.endState`, `Shot ${n}: ${name} end state`, current.endState ?? '', (d, v) => setPropState(d.shots[i], slug, current.state, v),
                      { look: 'small', caption: `${name} after`, placeholder: 'Only if it changes during the shot', maxLength: PROP_STATE_MAX })}
                  </div>;
                })}
                {props.issues[`shots.${i}.durationSeconds`] && <div id={`${fieldId(`shots.${i}.durationSeconds`)}-error`} className="derr !mt-0"><CrossIcon /><span>{props.issues[`shots.${i}.durationSeconds`]}</span></div>}
                {field(`shots.${i}.action`, `Shot ${n} action`, shot.action, (d, v) => { if (d.shots[i].imagePrompt === d.shots[i].action) d.shots[i].imagePrompt = v; d.shots[i].action = v; }, { placeholder: 'Describe what happens in this shot' })}
                {(!props.readOnly || shot.endState) && field(`shots.${i}.endState`, `Shot ${n} end position`, shot.endState ?? '', (d, v) => {
                  if (v.trim()) d.shots[i].endState = v;
                  else delete d.shots[i].endState;
                }, { look: 'small', caption: 'End position', placeholder: 'Optional · where a vehicle, body, or object ends up', maxLength: SHOT_END_STATE_MAX })}
                {/* the one line burned in for this shot (subtitle, else dialogue); clearing it leaves the shot silent */}
                {field(`shots.${i}.line`, `Shot ${n} line on screen`, shot[lineField] ?? '', (d, v) => {
                  if (v.trim()) d.shots[i][lineField] = v;
                  else { delete d.shots[i].subtitle; delete d.shots[i].dialogue; }
                }, { look: 'small', caption: 'Line on screen', aside: counter(readableCaption(shot)) })}
                {field(`shots.${i}.continuityNotes`, `Shot ${n} continuity`, shot.continuityNotes, (d, v) => { d.shots[i].continuityNotes = v; }, { look: 'small', caption: 'Continuity' })}
                {/* open for the focused shot, a prompt with an issue, and an added shot whose prompts are still empty */}
                <details className="prompts" open={focused || Boolean(props.issues[`shots.${i}.imagePrompt`] || props.issues[`shots.${i}.motionPrompt`]) || !shot.imagePrompt || !shot.motionPrompt || undefined}>
                  <summary>Image and motion prompts</summary>
                  <div className="workshop-prompt-fields grid grid-cols-2 gap-4 pt-2">
                    {field(`shots.${i}.imagePrompt`, `Shot ${n} image prompt`, shot.imagePrompt, (d, v) => { d.shots[i].imagePrompt = v; }, { look: 'mono', caption: 'Image prompt' })}
                    {field(`shots.${i}.motionPrompt`, `Shot ${n} motion prompt`, shot.motionPrompt, (d, v) => { d.shots[i].motionPrompt = v; }, { look: 'mono', caption: 'Motion prompt' })}
                  </div>
                </details>
              </div>
              <RowSide mark={editedShot(shot)} noun="shot" n={n} readOnly={props.readOnly}
                onAdd={() => addShot(i)} onRemove={() => removeShot(i)}
                addDisabled={Boolean(props.disabled) || content.shots.length >= SHOT_COUNT_MAX} removeDisabled={Boolean(props.disabled) || content.shots.length <= SHOT_COUNT_FLOOR} />
            </div>
          );
        })}
      </Section>
    </>
  );
}

/** The first-3-seconds checkpoint above the episode and shot list: each line jumps to the field it comes from. Advisory only. */
export function FirstSeconds({ lines, onJump }: { lines: CheckLine[]; onJump: (jump: Jump) => void }) {
  return (
    <section aria-label="First 3 seconds" className="first-seconds w-[720px] max-w-full border border-line rounded-[var(--r-2)] bg-ink-1 px-2 pt-3 pb-1">
      <h2 className="sec-h px-2">First 3 seconds<span className="font-normal">advisory, never blocks approval</span></h2>
      <ul className="grid grid-cols-2 gap-x-2 mt-1">
        {lines.map((line) => {
          const body = (
            <>
              <span className="text-12 text-fg-3 pt-px">{line.label}</span>
              <span className={`line-clamp-2 ${line.warning ? 'text-amber' : 'text-fg-2'}`}>
                {line.warning && <AlertIcon className="i size-3.5 inline -mt-0.5 mr-1.5" />}{line.text}
              </span>
            </>
          );
          const row = 'w-full min-h-[var(--target)] grid grid-cols-[64px_1fr] gap-3 items-baseline px-2 py-2.5 rounded-[var(--r-2)] text-left text-13';
          return (
            <li key={line.label} className={line.label === 'Second 3' ? 'col-span-2' : undefined}>
              {line.jump
                ? <button type="button" className={`${row} hover:bg-ink-2 transition-colors`} title={line.text} onClick={() => onJump(line.jump!)}>{body}</button>
                : <div className={row}>{body}</div>}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
