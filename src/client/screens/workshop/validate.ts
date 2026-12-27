import type { ContentOf } from '../../data/workshop';
import type { BibleInput, DocumentKind, ScriptInput, ShotListInput } from '../../../shared';

/** Field path (also the control's DOM id) -> message naming the problem and the fix. */
export type Issues = Record<string, string>;

/** Subtitles burn into a 720 px frame: two lines hold about 84 characters. */
export const subtitleMax = 84;

const filled = (value: string) => value.trim().length > 0;

const required = (issues: Issues, path: string, value: string | undefined, what: string) => {
  if (!value?.trim()) issues[path] = `${what} is empty. Write it, or the stage after this one has nothing to work from.`;
};
const subtitle = (issues: Issues, path: string, value: string | undefined) => {
  const length = value?.trim().length ?? 0;
  if (length > subtitleMax) issues[path] = `Subtitle is ${length} characters. Keep it under ${subtitleMax} so it fits two lines at 720 px.`;
};

/** Speaker and line of a script dialogue (`"Julian: Sign."`); a line without a speaker keeps the whole text. */
export function splitDialogue(dialogue: string): { speaker: string; line: string } {
  const at = dialogue.indexOf(': ');
  return at > 0 && at < 40 ? { speaker: dialogue.slice(0, at), line: dialogue.slice(at + 2) } : { speaker: '', line: dialogue };
}

export function validate<K extends DocumentKind>(kind: K, content: ContentOf<K>): Issues {
  const issues: Issues = {};
  if (kind === 'bible') {
    const bible = content as BibleInput;
    required(issues, 'premise', bible.premise, 'The premise');
    if (!bible.visualRules.palette.some(filled)) issues['visualRules.palette'] = 'The palette is empty. Name at least one color, one per line.';
    if (!bible.visualRules.lensLighting.some(filled)) issues['visualRules.lensLighting'] = 'Lens and light is empty. Name at least one rule, one per line.';
    bible.characters.forEach((c, i) => {
      required(issues, `characters.${i}.name`, c.name, 'The name');
      required(issues, `characters.${i}.wardrobe`, c.wardrobe, 'The wardrobe');
      if (!c.identityRules.some(filled)) issues[`characters.${i}.identityRules`] = 'No identity rules. Add at least one, one per line; references are checked against them.';
    });
    bible.locations.forEach((l, i) => required(issues, `locations.${i}.name`, l.name, 'The location name'));
  } else if (kind === 'script') {
    const script = content as ScriptInput;
    required(issues, 'title', script.title, 'The title');
    required(issues, 'hook.text', script.hook.text, 'The hook');
    script.beats.forEach((b, i) => {
      required(issues, `beats.${i}.visual`, b.visual, 'The beat');
      subtitle(issues, `beats.${i}.dialogue`, b.dialogue && splitDialogue(b.dialogue).line);
      subtitle(issues, `beats.${i}.caption`, b.caption);
    });
    required(issues, 'cliffhanger.text', script.cliffhanger.text, 'The cliffhanger');
  } else {
    (content as ShotListInput).shots.forEach((s, i) => {
      if (!(s.durationSeconds >= 2 && s.durationSeconds <= 5)) issues[`shots.${i}.durationSeconds`] = 'Clips are 2–5 s in v0. Split the beat into two shots or shorten it.';
      else if (!Number.isInteger(s.durationSeconds)) issues[`shots.${i}.durationSeconds`] = 'Clips are whole seconds in v0. Round it to 2, 3, 4, or 5 s.';
      required(issues, `shots.${i}.action`, s.action, 'The action');
      subtitle(issues, `shots.${i}.subtitle`, s.subtitle);
      required(issues, `shots.${i}.imagePrompt`, s.imagePrompt, 'The image prompt');
      required(issues, `shots.${i}.motionPrompt`, s.motionPrompt, 'The motion prompt');
    });
  }
  return issues;
}

/** What gets saved: list fields are edited as one item per line, so blank lines and blank tropes drop out. */
export function clean<K extends DocumentKind>(kind: K, content: ContentOf<K>): ContentOf<K> {
  if (kind !== 'bible') return content;
  const bible = structuredClone(content as BibleInput);
  const keep = (items: string[]) => items.map((s) => s.trim()).filter(filled);
  bible.tropes = keep(bible.tropes);
  bible.visualRules.palette = keep(bible.visualRules.palette);
  bible.visualRules.lensLighting = keep(bible.visualRules.lensLighting);
  bible.characters.forEach((c) => { c.identityRules = keep(c.identityRules); });
  bible.promises = keep(bible.promises);
  bible.relationships = keep(bible.relationships);
  bible.continuityNotes = keep(bible.continuityNotes);
  return bible as ContentOf<K>;
}
