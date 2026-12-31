import { Bible, StyleResolution } from '../../shared/schema/index.js';
import type { BibleInput, ShotListInput } from '../../shared/schema/index.js';
import { styleFromSeed, type BibleStyle } from '../../shared/style.js';

const word = /[\p{L}\p{N}\p{M}]+/gu;
const words = (text: string) => text.normalize('NFKC').toLowerCase().match(word) ?? [];
const joinWords = (text: string) => ` ${words(text).join(' ')} `;
const url = /(?:[a-z][a-z\d+.-]*:\/\/|\bwww\.|\b[a-z0-9-]+\.(?:com|net|org|io|ai|tv|jp|co|edu)\b)/iu;

/** Compare whole words (or consecutive words for a phrase), not substrings. */
export function styleReferenceIssues(style: BibleStyle | undefined, content: BibleInput | ShotListInput): string[] {
  if (!style?.reference) return [];
  const terms = [style.reference, ...(style.avoidTerms ?? [])]
    .map((term) => ({ term, phrase: joinWords(term) }))
    .filter(({ phrase }) => phrase !== '  ');
  const issues: string[] = [];
  const check = (path: string, value: string) => {
    const haystack = joinWords(value);
    if (url.test(value)) issues.push(`${path}: use original visual details without links`);
    for (const { term, phrase } of terms) {
      if (haystack.includes(phrase)) issues.push(`${path}: remove ${JSON.stringify(term)}`);
    }
  };
  if ('shots' in content) {
    content.shots.forEach((shot, i) => {
      for (const field of ['imagePrompt', 'motionPrompt', 'framing', 'action', 'continuityNotes'] as const) check(`/shots/${i}/${field}`, shot[field]);
      // the end state is drawn into the end keyframe
      if (shot.endState) check(`/shots/${i}/endState`, shot.endState);
    });
  } else {
    for (const [field, value] of Object.entries(style.brief ?? {})) check(`/visualRules/style/brief/${field}`, value);
    for (const field of ['palette', 'lensLighting'] as const) content.visualRules[field].forEach((value, i) => check(`/visualRules/${field}/${i}`, value));
    content.characters.forEach((character, i) => {
      for (const field of ['name', 'description', 'wardrobe', 'identityRules', 'role', 'slug'] as const) {
        const value = character[field];
        if (typeof value === 'string') check(`/characters/${i}/${field}`, value);
        else value.forEach((rule, j) => check(`/characters/${i}/${field}/${j}`, rule));
      }
    });
    for (const key of ['props', 'locations'] as const) (content[key] ?? []).forEach((entry, i) => {
      for (const field of ['name', 'description', 'slug'] as const) check(`/${key}/${i}/${field}`, entry[field]);
    });
  }
  return issues;
}

export function applyStyleResolution(bible: BibleInput, seed: BibleStyle, value: unknown) {
  const result = StyleResolution.safeParse(value);
  if (!result.success) return {
    issues: result.error.issues.map(({ path, message }) => `/visualRules/style${path.length ? `/${path.join('/')}` : ''}: ${message}`),
  };
  const { status, avoidTerms } = result.data;
  const style: BibleStyle = {
    ...styleFromSeed({ mode: seed.mode, reference: seed.reference }),
    status,
    avoidTerms: avoidTerms ?? [],
    ...(status === 'resolved' ? { brief: result.data.brief } : {}),
  };
  // A style-only request may start from a previously stored snapshot, not a fresh parse.
  const candidate = Bible.safeParse({ ...bible, visualRules: { ...bible.visualRules, style } });
  if (!candidate.success) return {
    issues: candidate.error.issues.map(({ path, message }) => `/${path.join('/')}: ${message}`),
  };
  return { content: candidate.data, issues: styleReferenceIssues(style, candidate.data) };
}
