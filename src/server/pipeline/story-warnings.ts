import type Database from 'better-sqlite3';
import { HOOK_SECONDS, hookWindow } from '../../shared/captions.js';
import type { BibleInput, CreateDocumentInput, ScriptInput, SeriesMemory, ShotListInput } from '../../shared/schema/index.js';
import { seriesMemory } from './series-memory.js';

export type StoryWarningSeries = {
  episodeNumber: number;
  memory: SeriesMemory;
};

// Term overlap is only a review hint: it cannot tell whether a scene delivers a story beat.
const scriptWords = (text: string): string[] => [...(text.toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? [])];
const scriptStopWords = new Set(['a', 'an', 'and', 'are', 'at', 'before', 'by', 'for', 'from', 'her', 'his', 'in', 'into', 'is', 'of', 'on', 'or', 'the', 'to', 'with']);
const wordStem = (word: string): string => {
  if (!/^[a-z0-9]+$/u.test(word)) return word;
  if (word.length > 5 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  for (const suffix of ['ing', 'ed', 'es', 's']) if (word.length > suffix.length + 2 && word.endsWith(suffix)) return word.slice(0, -suffix.length);
  return word;
};
const isAsciiWord = (word: string) => /^[a-z0-9]+$/u.test(word);
const wordTerms = (word: string): string[] => {
  if (isAsciiWord(word)) return [wordStem(word)];
  return word.length < 2 ? [] : Array.from({ length: word.length - 1 }, (_, index) => word.slice(index, index + 2));
};
const groundingTerms = (text: string): string[] => scriptWords(text).flatMap(wordTerms);
const groundedIn = (text: string, sourceTerms: readonly string[]): boolean => {
  const target = new Set(groundingTerms(text));
  return sourceTerms.some((term) => target.has(term));
};
const characterTerms = (character: BibleInput['characters'][number]) => groundingTerms(`${character.name} ${character.slug}`);
const storyTerms = (text: string, names?: ReadonlySet<string>): string[] => scriptWords(text)
  .filter((word) => !isAsciiWord(word) || (word.length > 2 && !scriptStopWords.has(word)))
  .flatMap(wordTerms).filter((term) => !names?.has(term));

const RECAP_LANGUAGE = /\b(?:previously|last\s+time|last\s+episode|recap|as\s+you\s+know|remember\s+when)\b/i;

function storyContractIssues(firstText: string, lastText: string, script: ScriptInput, names: ReadonlySet<string>, lastCaption?: string) {
  const hookTerms = storyTerms(script.hook.text, names);
  const cliffhangerTerms = storyTerms(script.cliffhanger.text, names);
  return {
    hookMissing: !firstText || (hookTerms.length > 0 && !groundedIn(firstText, hookTerms)),
    cliffhangerMissing: !lastText || (cliffhangerTerms.length > 0 && (
      !groundedIn(lastText, cliffhangerTerms) || (lastCaption !== undefined && !groundedIn(lastCaption, cliffhangerTerms))
    )),
  };
}

const beatText = (beat: ScriptInput['beats'][number]) => [beat.visual, beat.dialogue, beat.caption].filter(Boolean).join(' ');
const scriptText = (script: ScriptInput) => [
  script.hook.text,
  ...script.beats.map(beatText),
  script.payoff?.text,
  script.cliffhanger.text,
].filter((value): value is string => Boolean(value)).join(' ');

export function scriptStoryWarnings(script: ScriptInput, bible: BibleInput, series?: StoryWarningSeries): string[] {
  const warnings: string[] = [];
  const allText = scriptText(script);
  const characters = bible.characters.map(characterTerms);
  const names = new Set(characters.flat());
  const premiseCharacters = characters.filter((terms) => groundedIn(bible.premise, terms));
  const hasPremiseCharacter = (premiseCharacters.length ? premiseCharacters : characters).some((terms) => groundedIn(allText, terms));
  const premiseConcept = storyTerms(bible.premise, names);
  const conflictMarkers = ['betray', 'conflict', 'confront', 'danger', 'escape', 'lie', 'lose', 'proof', 'secret', 'threat'];
  const hasCentralConflict = groundedIn(allText, premiseConcept)
    || groundedIn(allText, conflictMarkers.flatMap(wordTerms));
  if (!hasPremiseCharacter || !hasCentralConflict) warnings.push('Check that the script follows the premise character and central conflict.');

  const story = storyContractIssues(beatText(script.beats[0]), beatText(script.beats[script.beats.length - 1]), script, names);
  if (story.hookMissing) warnings.push('Check that the first beat delivers the hook.');

  const interior = script.beats.slice(1, -1).map((beat) => storyTerms(beat.visual).join(' ')).filter(Boolean);
  if (new Set(interior).size !== interior.length) warnings.push('Some middle beats repeat. Check that the conflict builds.');

  if (story.cliffhangerMissing) warnings.push('Check that the final beat leaves the cliffhanger unresolved.');

  // W1: whole episode asks and answers its own dramatic question.
  if (!script.question?.trim() || !script.payoff?.text.trim()) {
    warnings.push('Check that the episode asks its own question and answers it.');
  }

  if (series && series.episodeNumber >= 2) {
    // E1: first 3 s window names a principal character and carries a relationship or stake term.
    const beatSeconds = script.beats.length ? script.targetSeconds / script.beats.length : HOOK_SECONDS;
    const openingText = hookWindow(script.beats.map((beat) => ({ ...beat, durationSeconds: beatSeconds })))
      .onScreen.map(beatText).join(' ');
    const continuitySources = [
      ...series.memory.openThreads,
      ...(series.memory.previousCliffhanger ? [series.memory.previousCliffhanger] : []),
    ];
    const stakeTerms = [...bible.relationships, ...continuitySources].flatMap((text) => storyTerms(text, names));
    const hasOpeningCharacter = characters.length === 0 || characters.some((terms) => groundedIn(openingText, terms));
    const hasOpeningStake = stakeTerms.length === 0 || groundedIn(openingText, stakeTerms);
    if (!hasOpeningCharacter || !hasOpeningStake) {
      warnings.push('Check that the first seconds tell a new viewer who these people are and what is at stake.');
    }

    // E2: no recap language.
    if (RECAP_LANGUAGE.test(allText)) {
      warnings.push('Remove recap lines; show the situation inside the scene.');
    }

    // C1: follows from an open thread or the previous cliffhanger.
    const continuityTerms = continuitySources.flatMap((text) => storyTerms(text, names));
    if (continuityTerms.length > 0 && !groundedIn(allText, continuityTerms)) {
      warnings.push('Check that the episode follows from what happened before.');
    }
  }

  return warnings;
}

export function shotStoryWarnings({ shots }: ShotListInput, bible: BibleInput, script: ScriptInput): string[] {
  const warnings: string[] = [];
  const names = new Set(bible.characters.flatMap(characterTerms));
  const firstShot = shots[0];
  const hookText = [firstShot?.action, firstShot?.dialogue, firstShot?.subtitle].filter((value): value is string => Boolean(value)).join(' ');
  const finalShot = shots.at(-1);
  const finalCaption = [finalShot?.dialogue, finalShot?.subtitle].filter((value): value is string => Boolean(value)).join(' ');
  const story = storyContractIssues(hookText, finalShot?.action ?? '', script, names, finalCaption);
  if (story.hookMissing) warnings.push('Check that the first shot delivers the approved hook.');
  const interior = shots.slice(1, -1);
  const repeatedAction = new Set(interior.map((shot) => shot.action.trim().toLowerCase())).size !== interior.length;
  const interiorDialogue = interior.map((shot) => (shot.dialogue ?? shot.subtitle)?.trim().toLowerCase()).filter((value): value is string => Boolean(value));
  const repeatedDialogue = new Set(interiorDialogue).size !== interiorDialogue.length;
  if (repeatedAction || repeatedDialogue) warnings.push('Some middle shots repeat the same action or line.');
  if (story.cliffhangerMissing) warnings.push('Check that the final shot and caption deliver the approved cliffhanger.');
  return warnings;
}

function approvedDocumentContent<T>(
  db: Database.Database,
  projectId: string,
  kind: 'bible' | 'script',
  episodeId?: string,
): T | undefined {
  const row = (kind === 'bible'
    ? db.prepare("SELECT content_json FROM documents WHERE project_id = ? AND kind = 'bible' AND status = 'approved' ORDER BY version DESC LIMIT 1").get(projectId)
    : db.prepare("SELECT content_json FROM documents WHERE project_id = ? AND episode_id = ? AND kind = 'script' AND status = 'approved' ORDER BY version DESC LIMIT 1").get(projectId, episodeId)
  ) as { content_json: string } | undefined;
  if (!row) return undefined;
  try { return JSON.parse(row.content_json) as T; } catch { return undefined; }
}

/** Computes soft story warnings for every script and shot-list version written through the documents repository. */
export function documentStoryWarnings(
  db: Database.Database,
  projectId: string,
  input: CreateDocumentInput,
): string[] {
  if (input.kind === 'bible') return [];
  const bible = approvedDocumentContent<BibleInput>(db, projectId, 'bible');
  if (!bible) return [];
  if (input.kind === 'script') {
    const episode = db.prepare('SELECT number FROM episodes WHERE project_id = ? AND id = ?')
      .get(projectId, input.episodeId) as { number: number } | undefined;
    const series = episode
      ? { episodeNumber: episode.number, memory: seriesMemory(db, projectId, episode.number) }
      : undefined;
    return scriptStoryWarnings(input.content, bible, series);
  }
  const script = approvedDocumentContent<ScriptInput>(db, projectId, 'script', input.episodeId);
  return script ? shotStoryWarnings(input.content, bible, script) : [];
}
