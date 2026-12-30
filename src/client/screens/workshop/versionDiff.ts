import type { ContentOf } from '../../data/workshop';
import type { DocumentKind } from '../../../shared';

export type DiffRow = { label: string; before: string; after: string };

const labels: Record<string, string> = { visualRules: 'Visual rules', continuityNotes: 'Continuity notes', targetSeconds: 'Target length', castSlugs: 'Cast', propSlugs: 'Props', locationSlug: 'Location', durationSeconds: 'Duration', imagePrompt: 'Image prompt', motionPrompt: 'Motion prompt' };
const label = (key: string) => labels[key] ?? key.replace(/([A-Z])/g, ' $1').toLowerCase().replace(/^./, (c) => c.toUpperCase());
type Item = Record<string, unknown>;
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const isItem = (value: unknown): value is Item => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const readable = (value: unknown, inline = false): string => {
  if (value === null || value === undefined || value === '') return '—';
  if (Array.isArray(value)) return value.length ? value.map((entry) => readable(entry, inline)).join(value.some(isItem) ? '\n\n' : inline ? ', ' : '\n') : '—';
  if (isItem(value)) return fields(value, Object.keys(value));
  return String(value);
};
// slugs are internal keys; the name next to them is what a writer reads
const fields = (item: Item, keys: string[]) => keys.filter((key) => !['slug', 'shotKey'].includes(key) && (key !== 'ordinal' || item.shotKey === undefined) && item[key] !== undefined).map((key) => `${label(key)}: ${readable(item[key], true)}`).join('\n') || '—';
/** Both sides of one list item; an item on both sides shows only the fields that differ. */
const itemSides = (before: Item | undefined, after: Item | undefined) => {
  if (!before || !after) return { before: readable(before), after: readable(after) };
  const differ = Array.from(new Set([...Object.keys(before), ...Object.keys(after)])).filter((key) => !same(before[key], after[key]));
  return { before: fields(before, differ), after: fields(after, differ) };
};
/** "Shot 03", "Beat 02", "Characters · Priya Rao": one row per list item, so one added character is one row, not the whole list. */
const itemLabel = (key: string, item: Item | undefined, index: number) => {
  if (key === 'shots') return `Shot ${String(item?.ordinal ?? index + 1).padStart(2, '0')}`;
  if (key === 'beats') return `Beat ${String(index + 1).padStart(2, '0')}`;
  return `${label(key)} · ${String(item?.name ?? item?.label ?? item?.slug ?? index + 1)}`;
};

/** A shot without its place in the list: a move alone is not a change. */
const unplaced = (item: Item) => ({ ...item, ordinal: undefined, shotKey: undefined });
const shotNumber = (item: Item) => String(item.ordinal).padStart(2, '0');

/**
 * Shots matched by key ("Shot 06 added", "Shot 03 removed"); a shot without a key (a version saved before keys) takes the key of
 * an identical shot on the other side, else of the unmatched shot at its number (a display match only; frames never use it).
 */
function shotRows(before: Item[], after: Item[], add: (row: DiffRow, equal: boolean) => void) {
  const keyOf = (item: Item, others: Item[]) => (item.shotKey ?? others.find((other) => same(unplaced(other), unplaced(item)))?.shotKey ?? `#${String(item.ordinal)}`) as string;
  const old = new Map(before.map((item) => [keyOf(item, after), item]));
  const next = new Map(after.map((item) => [keyOf(item, before), item]));
  for (const [key, item] of [...old]) {
    const twin = key.startsWith('#') ? [...next].find(([other, shot]) => shot.ordinal === item.ordinal && !old.has(other)) : undefined;
    if (twin) { old.delete(key); old.set(twin[0], item); }
  }
  for (const [key, item] of next) {
    const previous = old.get(key);
    if (!previous) { add({ label: `Shot ${shotNumber(item)} added`, before: '—', after: readable(item) }, false); continue; }
    const equal = same(unplaced(previous), unplaced(item));
    add({ label: `Shot ${shotNumber(item)}`, ...(equal ? { before: readable(previous), after: readable(item) } : itemSides(previous, item)) }, equal);
  }
  for (const [key, item] of old) if (!next.has(key)) add({ label: `Shot ${shotNumber(item)} removed`, before: readable(item), after: '—' }, false);
}

/**
 * A readable field-by-field comparison of two versions of one workshop document. Lists of records (characters, locations, beats,
 * shots) compare item by item: by slug when the items have one, shots by key, else by position (a reordered shot shows as changed in place).
 */
export function versionDiff(before: ContentOf<DocumentKind>, after: ContentOf<DocumentKind>): { changed: DiffRow[]; unchanged: DiffRow[] } {
  const changed: DiffRow[] = [];
  const unchanged: DiffRow[] = [];
  const add = (row: DiffRow, equal: boolean) => (equal ? unchanged : changed).push(row);
  for (const key of Array.from(new Set([...Object.keys(before), ...Object.keys(after)]))) {
    const oldValue = (before as Item)[key];
    const newValue = (after as Item)[key];
    if (Array.isArray(oldValue) && Array.isArray(newValue) && [...oldValue, ...newValue].length > 0 && [...oldValue, ...newValue].every(isItem)) {
      if (key === 'shots' && [...oldValue, ...newValue].some((item) => typeof (item as Item).shotKey === 'string')) {
        shotRows(oldValue as Item[], newValue as Item[], add);
        continue;
      }
      const bySlug = [...oldValue, ...newValue].every((item) => typeof (item as Item).slug === 'string');
      const keys = bySlug ? Array.from(new Set([...oldValue, ...newValue].map((item) => (item as Item).slug as string)))
        : Array.from({ length: Math.max(oldValue.length, newValue.length) }, (_, index) => index);
      keys.forEach((itemKey, index) => {
        const pick = (list: Item[]) => (bySlug ? list.find((item) => item.slug === itemKey) : list[index]);
        const oldItem = pick(oldValue as Item[]);
        const newItem = pick(newValue as Item[]);
        add({ label: itemLabel(key, newItem ?? oldItem, index), ...(same(oldItem, newItem) ? { before: readable(oldItem), after: readable(newItem) } : itemSides(oldItem, newItem)) }, same(oldItem, newItem));
      });
    } else add({ label: label(key), before: readable(oldValue), after: readable(newValue) }, same(oldValue, newValue));
  }
  return { changed, unchanged };
}
