import type { ContentOf } from '../../data/workshop';
import { HOOK_SECONDS, hookLineOffScreen, hookWindow, readableCaption, scriptHookLine, SHOT_END_STATE_MAX, type BibleInput, type DocumentKind, type ScriptInput, type ShotListInput } from '../../../shared';

/** Field path (also the control's DOM id) -> message naming the problem and the fix. */
export type Issues = Record<string, string>;

/** Subtitles burn into a 720 px frame: two lines hold about 84 characters. */
export const subtitleMax = 84;

const filled = (value: string) => value.trim().length > 0;
const keep = (items: string[]) => items.map((s) => s.trim()).filter(filled);

const required = (issues: Issues, path: string, value: string | undefined, what: string) => {
  if (!value?.trim()) issues[path] = `${what} is empty. Write it, or the stage after this one has nothing to work from.`;
};
const subtitle = (issues: Issues, path: string, value: string | undefined) => {
  const length = value?.trim().length ?? 0;
  if (length > subtitleMax) issues[path] = `This line is ${length} characters. Keep it under ${subtitleMax} so it fits two lines at 720 px.`;
};

/** Speaker and line of a script dialogue (`"Julian: Sign."`); a line without a speaker keeps the whole text. */
export function splitDialogue(dialogue: string): { speaker: string; line: string } {
  const at = dialogue.indexOf(': ');
  return at > 0 && at < 40 ? { speaker: dialogue.slice(0, at), line: dialogue.slice(at + 2) } : { speaker: '', line: dialogue };
}

function scriptMemoryIssues(memory: ScriptInput['memory']): Issues {
  if (!memory) return {};
  const happened = keep(memory.happened);
  const openThreads = keep(memory.openThreads);
  const { stateChanges } = memory;
  if (!happened.length && !openThreads.length && !stateChanges.length) return {};
  const issues: Issues = {};
  if (happened.length === 0) issues['memory.happened'] = 'Add at least one event that happened in this episode, one per line.';
  else if (happened.length > 3) issues['memory.happened'] = 'Keep at most 3 happened lines.';
  else if (happened.some((line) => line.length > 200)) issues['memory.happened'] = 'Keep each happened line under 200 characters.';
  if (openThreads.length > 6) issues['memory.openThreads'] = 'Keep at most 6 open threads.';
  else if (openThreads.some((line) => line.length > 200)) issues['memory.openThreads'] = 'Keep each open thread under 200 characters.';
  if (stateChanges.length > 10) issues['memory.stateChanges'] = 'Keep at most 10 state changes.';
  stateChanges.forEach((change, i) => {
    required(issues, `memory.stateChanges.${i}.slug`, change.slug, 'The character slug');
    if (change.slug.trim().length > 100) issues[`memory.stateChanges.${i}.slug`] = 'Keep the character slug under 100 characters.';
    required(issues, `memory.stateChanges.${i}.state`, change.state, 'The character state');
    if (change.state.trim().length > 200) issues[`memory.stateChanges.${i}.state`] = 'Keep the character state under 200 characters.';
  });
  return issues;
}

export function validate<K extends DocumentKind>(kind: K, content: ContentOf<K>): Issues {
  const issues: Issues = {};
  if (kind === 'bible') {
    const bible = content as BibleInput;
    required(issues, 'premise', bible.premise, 'The premise');
    if (!bible.visualRules.palette.some(filled)) issues['visualRules.palette'] = 'The palette is empty. Name at least one color, one per line.';
    if (!bible.visualRules.lensLighting.some(filled)) issues['visualRules.lensLighting'] = 'Lens and light is empty. Name at least one rule, one per line.';
    for (const [field, value] of Object.entries(bible.visualRules.style?.brief ?? {})) {
      if (!filled(value)) issues[`visualRules.style.brief.${field}`] = 'Add an original style detail.';
    }
    bible.characters.forEach((c, i) => {
      required(issues, `characters.${i}.name`, c.name, 'The name');
      required(issues, `characters.${i}.wardrobe`, c.wardrobe, 'The wardrobe');
      if (!c.identityRules.some(filled)) issues[`characters.${i}.identityRules`] = 'No identity rules. Add at least one, one per line; references are checked against them.';
    });
    bible.props?.forEach((prop, i) => {
      required(issues, `props.${i}.name`, prop.name, 'The prop name');
      required(issues, `props.${i}.description`, prop.description, 'The prop description');
    });
    bible.locations.forEach((l, i) => required(issues, `locations.${i}.name`, l.name, 'The location name'));
  } else if (kind === 'script') {
    const script = content as ScriptInput;
    required(issues, 'title', script.title, 'The title');
    required(issues, 'hook.text', script.hook.text, 'The hook');
    if (script.question && script.question.trim().length > 300) {
      issues.question = 'Keep the episode question under 300 characters.';
    }
    script.beats.forEach((b, i) => {
      required(issues, `beats.${i}.visual`, b.visual, 'The beat');
      subtitle(issues, `beats.${i}.dialogue`, b.dialogue && splitDialogue(b.dialogue).line);
      subtitle(issues, `beats.${i}.caption`, b.caption);
    });
    if (script.payoff && script.payoff.text.trim().length > 2_000) {
      issues['payoff.text'] = 'Keep the payoff under 2000 characters.';
    }
    required(issues, 'cliffhanger.text', script.cliffhanger.text, 'The cliffhanger');
    Object.assign(issues, scriptMemoryIssues(script.memory));
  } else {
    (content as ShotListInput).shots.forEach((s, i) => {
      if (!(s.durationSeconds >= 2 && s.durationSeconds <= 5)) issues[`shots.${i}.durationSeconds`] = 'Clips are 2–5 s in v0. Split the beat into two shots or shorten it.';
      else if (!Number.isInteger(s.durationSeconds)) issues[`shots.${i}.durationSeconds`] = 'Clips are whole seconds in v0. Round it to 2, 3, 4, or 5 s.';
      required(issues, `shots.${i}.action`, s.action, 'The action');
      if ((s.endState?.trim().length ?? 0) > SHOT_END_STATE_MAX) issues[`shots.${i}.endState`] = `Keep the end position to ${SHOT_END_STATE_MAX} characters or fewer.`;
      subtitle(issues, `shots.${i}.line`, readableCaption(s));
      required(issues, `shots.${i}.imagePrompt`, s.imagePrompt, 'The image prompt');
      required(issues, `shots.${i}.motionPrompt`, s.motionPrompt, 'The motion prompt');
      s.propStates?.forEach(({ slug, state, endState }) => {
        if (!filled(state) && endState?.trim()) issues[`shots.${i}.propStates.${slug}`] = 'Write the before state, or clear after.';
      });
    });
  }
  return issues;
}

function cleanScript(input: ScriptInput): ScriptInput {
  const script = structuredClone(input);
  if (script.question !== undefined) {
    const question = script.question.trim();
    if (question) script.question = question;
    else delete script.question;
  }
  if (script.payoff !== undefined) {
    const payoff = script.payoff.text.trim();
    if (payoff) script.payoff = { text: payoff, tag: script.payoff.tag.trim() || 'payoff' };
    else delete script.payoff;
  }
  if (script.memory !== undefined) {
    const happened = keep(script.memory.happened);
    const openThreads = keep(script.memory.openThreads);
    const stateChanges = script.memory.stateChanges
      .map((change) => ({ slug: change.slug.trim(), state: change.state.trim() }))
      .filter((change) => change.slug || change.state);
    if (happened.length || openThreads.length || stateChanges.length) {
      script.memory = { happened, openThreads, stateChanges };
    } else {
      delete script.memory;
    }
  }
  return script;
}

/** What gets saved: list fields are edited as one item per line, so blank lines and blank tropes drop out. */
export function clean<K extends DocumentKind>(kind: K, content: ContentOf<K>): ContentOf<K> {
  if (kind === 'script') return cleanScript(content as ScriptInput) as ContentOf<K>;
  if (kind !== 'bible') return content;
  const bible = structuredClone(content as BibleInput);
  bible.tropes = keep(bible.tropes);
  bible.visualRules.palette = keep(bible.visualRules.palette);
  bible.visualRules.lensLighting = keep(bible.visualRules.lensLighting);
  bible.characters.forEach((c) => { c.identityRules = keep(c.identityRules); });
  bible.promises = keep(bible.promises);
  bible.relationships = keep(bible.relationships);
  bible.continuityNotes = keep(bible.continuityNotes);
  return bible as ContentOf<K>;
}

/** The field a checkpoint line comes from: its document and validation path (also its DOM id). */
export type Jump = { kind: DocumentKind; path: string };
/**
 * One line of the first-3-seconds checkpoint: the evidence from the documents, or, when it is missing, an advisory
 * `warning` that says what is missing. A warning never blocks save or approve.
 */
export type CheckLine = { label: 'Opening' | 'Line' | 'Conflict' | 'Promise' | 'Second 3'; text: string; warning?: true; jump?: Jump };

const two = (n: number) => String(n).padStart(2, '0');
const has = (value: string | undefined): value is string => Boolean(value?.trim());

/** Which shot plays during second 3 (from 2 s up to 3 s), from the durations in timeline order. */
function secondThree(list: ShotListInput | undefined): CheckLine {
  const label = 'Second 3';
  if (!list) return { label, text: 'Timing shows once the shot list is written.' };
  let start = 0;
  for (const [i, shot] of list.shots.entries()) {
    const jump: Jump = { kind: 'shot_list', path: `shots.${i}.durationSeconds` };
    if (!(Number.isFinite(shot.durationSeconds) && shot.durationSeconds > 0)) return { label, text: `Shot ${two(shot.ordinal)} has no duration.`, warning: true, jump };
    const end = start + shot.durationSeconds;
    if (end >= HOOK_SECONDS) {
      const span = `Shot ${two(shot.ordinal)} · ${start}–${end} s`;
      if (i === 0 && end > HOOK_SECONDS) return { label, text: `${span}. The first cut comes after second 3.`, warning: true, jump };
      return { label, text: end === HOOK_SECONDS ? `${span}, cuts on second 3` : span, jump };
    }
    start = end;
  }
  return { label, text: `The shots end at ${start} s.`, warning: true };
}

/** The script view's opening: beat 1's action, then its line or caption. */
function scriptOpening(script: ScriptInput): CheckLine[] {
  const beat = script.beats[0];
  const opening: CheckLine = has(beat?.visual)
    ? { label: 'Opening', text: beat.visual, jump: { kind: 'script', path: 'beats.0.visual' } }
    : { label: 'Opening', text: 'Beat 01 has no action.', warning: true, jump: { kind: 'script', path: 'beats.0.visual' } };
  // a line emptied in the editor keeps its speaker ("Julian:"), which says nothing
  const dialogue = beat?.dialogue === undefined || /^[^:]{1,40}:\s*$/.test(beat.dialogue) ? undefined : splitDialogue(beat.dialogue);
  if (dialogue && has(dialogue.line)) return [opening, { label: 'Line', text: dialogue.speaker ? `${dialogue.speaker}: ${dialogue.line}` : dialogue.line, jump: { kind: 'script', path: 'beats.0.dialogue' } }];
  if (has(beat?.caption)) return [opening, { label: 'Line', text: `caption · ${beat.caption}`, jump: { kind: 'script', path: 'beats.0.caption' } }];
  // the beat's own line or caption field when it has one, else its action
  const path = beat?.dialogue !== undefined ? 'beats.0.dialogue' : beat?.caption !== undefined ? 'beats.0.caption' : 'beats.0.visual';
  return [opening, { label: 'Line', text: 'No line or caption. With the sound off, the picture is all.', warning: true, jump: { kind: 'script', path } }];
}

/** The shot-list view's opening: shot 1's action, then the first subtitle or line before second 3. */
function shotListOpening(shotList: ShotListInput): CheckLine[] {
  const first = shotList.shots[0];
  const opening: CheckLine = has(first?.action)
    ? { label: 'Opening', text: first.action, jump: { kind: 'shot_list', path: 'shots.0.action' } }
    : { label: 'Opening', text: 'Shot 01 has no action.', warning: true, jump: { kind: 'shot_list', path: 'shots.0.action' } };
  const { onScreen, unknown } = hookWindow(shotList.shots);
  const at = onScreen.findIndex((shot) => readableCaption(shot));
  const spoken = onScreen[at];
  if (spoken) return [opening, { label: 'Line', text: `${two(spoken.ordinal)} · ${readableCaption(spoken)}`, jump: { kind: 'shot_list', path: `shots.${at}.line` } }];
  if (unknown !== undefined) {
    const ordinal = two(shotList.shots[unknown].ordinal);
    return [opening, { label: 'Line', text: `Shot ${ordinal} has no duration, so timing after shot ${ordinal} is unknown.`, warning: true, jump: { kind: 'shot_list', path: `shots.${unknown}.durationSeconds` } }];
  }
  return [opening, { label: 'Line', text: 'No line on screen before second 3. With the sound off, the picture is all.', warning: true, jump: { kind: 'shot_list', path: 'shots.0.line' } }];
}

/** The hook's conflict, from the script; a hook line the shot list no longer shows in its first 3 s says so. */
function conflict(script: ScriptInput | undefined, shotList: ShotListInput | undefined): CheckLine {
  if (!script) return { label: 'Conflict', text: 'No episode script yet.', warning: true };
  const gone = shotList && hookLineOffScreen(scriptHookLine(script), hookWindow(shotList.shots).onScreen);
  if (gone) return { label: 'Conflict', text: `${gone} · no longer on screen in the first 3 s`, warning: true, jump: { kind: 'shot_list', path: 'shots.0.line' } };
  const jump: Jump = { kind: 'script', path: 'hook.text' };
  return has(script.hook.text) ? { label: 'Conflict', text: script.hook.text, jump } : { label: 'Conflict', text: 'The hook is empty.', warning: true, jump };
}

/** The bible's first promise, with a count of the rest. */
function promise(bible: BibleInput | undefined): CheckLine {
  const promises = bible?.promises.filter(has) ?? [];
  if (promises.length) return { label: 'Promise', text: promises.length > 1 ? `${promises[0]} · +${promises.length - 1} more` : promises[0], jump: { kind: 'bible', path: 'promises' } };
  return { label: 'Promise', text: 'The bible names no promise.', warning: true, ...(bible && { jump: { kind: 'bible', path: 'promises' } }) };
}

/**
 * The first-3-seconds checkpoint of the episode (`script`) or shot-list view, derived from the current documents:
 * opening visual, its line or caption, the hook's conflict, the bible's promise, and the shot that spans second 3.
 * The script's beat 1 realizes the hook (the writer's prompt says so); the shot list adds timing.
 */
export function firstSeconds(view: 'script' | 'shot_list', docs: { bible?: BibleInput; script?: ScriptInput; shotList?: ShotListInput }): CheckLine[] {
  const { bible, script, shotList } = docs;
  const opening = view === 'script' ? (script ? scriptOpening(script) : []) : shotList ? shotListOpening(shotList) : [];
  return [...opening, conflict(script, shotList), promise(bible), secondThree(shotList)];
}
