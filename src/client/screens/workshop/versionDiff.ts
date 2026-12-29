import type { ContentOf } from '../../data/workshop';
import type { DocumentKind } from '../../../shared';

export type DiffRow = { label: string; before: string; after: string };

const labels: Record<string, string> = {
  premise: 'Premise', tone: 'Tone', audience: 'Audience', visualRules: 'Visual rules', continuityNotes: 'Continuity notes',
  targetSeconds: 'Target length', beats: 'Beats', hook: 'Hook', cliffhanger: 'Cliffhanger', shots: 'Shots',
};
const label = (key: string) => labels[key] ?? key.replace(/([A-Z])/g, ' $1').toLowerCase().replace(/^./, (c) => c.toUpperCase());
const readable = (value: unknown): string => {
  if (value === null || value === undefined || value === '') return '—';
  // list items that are records (characters, beats) get a blank line between them so each reads as one block
  if (Array.isArray(value)) return value.length ? value.map(readable).join(value.some((item) => item && typeof item === 'object') ? '\n\n' : '\n') : '—';
  if (typeof value === 'object') return Object.entries(value as Record<string, unknown>).filter(([, entry]) => entry !== undefined).map(([key, entry]) => `${label(key)}: ${readable(entry)}`).join('\n');
  return String(value);
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

/** A readable field-by-field comparison of two versions of one workshop document: shots pair by position, other fields by key. */
export function versionDiff(kind: DocumentKind, before: ContentOf<DocumentKind>, after: ContentOf<DocumentKind>): { changed: DiffRow[]; unchanged: DiffRow[] } {
  const changed: DiffRow[] = [];
  const unchanged: DiffRow[] = [];
  const add = (row: DiffRow, equal: boolean) => (equal ? unchanged : changed).push(row);
  const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)]));
  for (const key of keys) {
    const oldValue = (before as Record<string, unknown>)[key];
    const newValue = (after as Record<string, unknown>)[key];
    if (kind === 'shot_list' && key === 'shots' && Array.isArray(oldValue) && Array.isArray(newValue)) {
      for (let index = 0; index < Math.max(oldValue.length, newValue.length); index += 1) {
        const oldShot = oldValue[index] as { ordinal?: number } | undefined;
        const newShot = newValue[index] as { ordinal?: number } | undefined;
        add({ label: `Shot ${String(newShot?.ordinal ?? oldShot?.ordinal ?? index + 1).padStart(2, '0')}`, before: readable(oldShot), after: readable(newShot) }, same(oldShot, newShot));
      }
    } else add({ label: label(key), before: readable(oldValue), after: readable(newValue) }, same(oldValue, newValue));
  }
  return { changed, unchanged };
}
