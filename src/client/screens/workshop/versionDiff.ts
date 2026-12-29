import type { ContentOf } from '../../data/workshop';
import type { DocumentKind } from '../../../shared';

export type DiffRow = { label: string; before: string; after: string };

const labels: Record<string, string> = { visualRules: 'Visual rules', continuityNotes: 'Continuity notes', targetSeconds: 'Target length' };
const label = (key: string) => labels[key] ?? key.replace(/([A-Z])/g, ' $1').toLowerCase().replace(/^./, (c) => c.toUpperCase());
type Item = Record<string, unknown>;
const isItem = (value: unknown): value is Item => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const readable = (value: unknown): string => {
  if (value === null || value === undefined || value === '') return '—';
  if (Array.isArray(value)) return value.length ? value.map(readable).join(value.some(isItem) ? '\n\n' : '\n') : '—';
  // slugs are internal keys; the name next to them is what a writer reads
  if (isItem(value)) return Object.entries(value).filter(([key, entry]) => key !== 'slug' && entry !== undefined).map(([key, entry]) => `${label(key)}: ${readable(entry)}`).join('\n');
  return String(value);
};
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
/** "Shot 03", "Beat 02", "Characters · Priya Rao": one row per list item, so one added character is one row, not the whole list. */
const itemLabel = (key: string, item: Item | undefined, index: number) => {
  if (key === 'shots') return `Shot ${String(item?.ordinal ?? index + 1).padStart(2, '0')}`;
  if (key === 'beats') return `Beat ${String(index + 1).padStart(2, '0')}`;
  return `${label(key)} · ${String(item?.name ?? item?.label ?? item?.slug ?? index + 1)}`;
};

/**
 * A readable field-by-field comparison of two versions of one workshop document. Lists of records (characters, locations, beats,
 * shots) compare item by item: by slug when the items have one, else by position (a reordered shot shows as changed in place).
 */
export function versionDiff(before: ContentOf<DocumentKind>, after: ContentOf<DocumentKind>): { changed: DiffRow[]; unchanged: DiffRow[] } {
  const changed: DiffRow[] = [];
  const unchanged: DiffRow[] = [];
  const add = (row: DiffRow, equal: boolean) => (equal ? unchanged : changed).push(row);
  for (const key of Array.from(new Set([...Object.keys(before), ...Object.keys(after)]))) {
    const oldValue = (before as Item)[key];
    const newValue = (after as Item)[key];
    if (Array.isArray(oldValue) && Array.isArray(newValue) && [...oldValue, ...newValue].length > 0 && [...oldValue, ...newValue].every(isItem)) {
      const bySlug = [...oldValue, ...newValue].every((item) => typeof (item as Item).slug === 'string');
      const keys = bySlug ? Array.from(new Set([...oldValue, ...newValue].map((item) => (item as Item).slug as string))) : Array.from({ length: Math.max(oldValue.length, newValue.length) }, (_, index) => index);
      keys.forEach((itemKey, index) => {
        const pick = (list: Item[]) => (bySlug ? list.find((item) => item.slug === itemKey) : list[index]);
        const oldItem = pick(oldValue as Item[]);
        const newItem = pick(newValue as Item[]);
        add({ label: itemLabel(key, newItem ?? oldItem, index), before: readable(oldItem), after: readable(newItem) }, same(oldItem, newItem));
      });
    } else add({ label: label(key), before: readable(oldValue), after: readable(newValue) }, same(oldValue, newValue));
  }
  return { changed, unchanged };
}
