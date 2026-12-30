import type { ContentOf } from '../../data/workshop';
import { readableCaption, type BibleInput, type DocumentKind } from '../../../shared';

/** `shot`: the row is one shot of a shot list, so a count of them reads "unchanged shots", not "fields". */
export type DiffRow = { label: string; before: string; after: string; shot?: true };

const labels: Record<string, string> = { visualRules: 'Visual rules', continuityNotes: 'Continuity notes', targetSeconds: 'Target length', castSlugs: 'Cast', propSlugs: 'Props', locationSlug: 'Location', durationSeconds: 'Duration', imagePrompt: 'Image prompt', motionPrompt: 'Motion prompt', lineOnScreen: 'Line on screen' };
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

/** A shot as the editor shows it, without its number: names for slugs, seconds with a unit, and its burned-in line as one "Line on screen" field. */
function shown(item: Item, bible: BibleInput | undefined): Item {
  // a slug the guide no longer lists still reads as words ("amber-scarf" as "Amber scarf")
  const name = (list: { slug: string; name: string }[] | undefined) => (slug: unknown) => list?.find((entry) => entry.slug === slug)?.name
    ?? String(slug).replace(/[-_]+/g, ' ').replace(/^./, (c) => c.toUpperCase());
  let lined = false;
  return Object.fromEntries(Object.entries(item).flatMap(([key, value]): [string, unknown][] => {
    if (key === 'dialogue' || key === 'subtitle') { if (lined) return []; lined = true; return [['lineOnScreen', readableCaption(item)]]; }
    if (key === 'castSlugs' && Array.isArray(value)) return [[key, value.map(name(bible?.characters))]];
    if (key === 'propSlugs' && Array.isArray(value)) return [[key, value.map(name(bible?.props))]];
    if (key === 'locationSlug') return [[key, name(bible?.locations)(value)]];
    if (key === 'durationSeconds' && typeof value === 'number') return [[key, `${value} s`]];
    // the row label carries the number
    if (key === 'ordinal' || key === 'shotKey') return [];
    return [[key, value]];
  }));
}

/** How alike two shots are: the share of their fields that hold the same value. */
const likeness = (a: Item, b: Item) => {
  const keys = Array.from(new Set([...Object.keys(a), ...Object.keys(b)])).filter((key) => key !== 'ordinal' && key !== 'shotKey');
  return keys.filter((key) => same(a[key], b[key])).length / Math.max(1, keys.length);
};

/**
 * Shots matched by key ("Shot 06 added", "Shot 03 removed"). A shot without a key (a version saved before keys) takes the key of
 * the most alike unmatched shot on the other side with the same action, else it pairs with the unmatched shot at its number (a
 * display match only; frames never use it).
 */
function shotRows(before: Item[], after: Item[], bible: BibleInput | undefined, add: (row: DiffRow, equal: boolean) => void) {
  const keyed = (list: Item[]) => list.filter((item) => typeof item.shotKey === 'string');
  const keyless = [...before.filter((item) => typeof item.shotKey !== 'string').map((item) => ({ item, others: keyed(after) })),
    ...after.filter((item) => typeof item.shotKey !== 'string').map((item) => ({ item, others: keyed(before) }))];
  const keys = new Map<Item, string>();
  // a key on both sides is already a pair
  const taken = new Set(keyed(before).map((item) => item.shotKey as string).filter((key) => keyed(after).some((item) => item.shotKey === key)));
  const pairs = keyless.flatMap(({ item, others }) => others.filter((other) => same(other.action, item.action))
    .map((other) => ({ item, key: other.shotKey as string, score: likeness(item, other) }))).sort((a, b) => b.score - a.score);
  for (const { item, key } of pairs) {
    if (keys.has(item) || taken.has(key)) continue;
    keys.set(item, key); taken.add(key);
  }
  const keyOf = (item: Item) => (item.shotKey ?? keys.get(item) ?? `#${String(item.ordinal)}`) as string;
  const old = new Map(before.map((item) => [keyOf(item), item]));
  const next = new Map(after.map((item) => [keyOf(item), item]));
  for (const [key, item] of [...old]) {
    const twin = key.startsWith('#') ? [...next].find(([other, shot]) => shot.ordinal === item.ordinal && !old.has(other)) : undefined;
    if (twin) { old.delete(key); old.set(twin[0], item); }
  }
  const sides = (previous: Item | undefined, item: Item | undefined) => itemSides(previous && shown(previous, bible), item && shown(item, bible));
  // timeline order in the latest version's numbering: a removed shot sits after the shot that came before it, which says its old number
  const rows: { at: number; row: DiffRow; equal: boolean }[] = [];
  for (const [key, item] of next) {
    const previous = old.get(key);
    const at = Number(item.ordinal);
    if (!previous) { rows.push({ at, row: { label: `Shot ${shotNumber(item)} added`, ...sides(undefined, item), shot: true }, equal: false }); continue; }
    const equal = same(unplaced(previous), unplaced(item));
    rows.push({ at, row: { label: `Shot ${shotNumber(item)}`, ...(equal ? { before: readable(shown(previous, bible)), after: readable(shown(item, bible)) } : sides(previous, item)), shot: true }, equal });
  }
  const oldOrder = [...old].sort(([, a], [, b]) => Number(a.ordinal) - Number(b.ordinal));
  oldOrder.forEach(([key, item], index) => {
    if (next.has(key)) return;
    const kept = oldOrder.slice(0, index).reverse().find(([other]) => next.has(other));
    rows.push({ at: (kept ? Number(next.get(kept[0])!.ordinal) : 0) + 0.5 + index / 1000, row: { label: `Shot removed (was ${shotNumber(item)})`, ...sides(item, undefined), shot: true }, equal: false });
  });
  for (const { row, equal } of rows.sort((a, b) => a.at - b.at)) add(row, equal);
}

/**
 * A readable field-by-field comparison of two versions of one workshop document. Lists of records (characters, locations, beats,
 * shots) compare item by item: by slug when the items have one, shots by key, else by position (a reordered shot shows as changed in place).
 */
export function versionDiff(before: ContentOf<DocumentKind>, after: ContentOf<DocumentKind>, bible?: BibleInput): { changed: DiffRow[]; unchanged: DiffRow[] } {
  const changed: DiffRow[] = [];
  const unchanged: DiffRow[] = [];
  const add = (row: DiffRow, equal: boolean) => (equal ? unchanged : changed).push(row);
  for (const key of Array.from(new Set([...Object.keys(before), ...Object.keys(after)]))) {
    const oldValue = (before as Item)[key];
    const newValue = (after as Item)[key];
    if (Array.isArray(oldValue) && Array.isArray(newValue) && [...oldValue, ...newValue].length > 0 && [...oldValue, ...newValue].every(isItem)) {
      if (key === 'shots' && [...oldValue, ...newValue].some((item) => typeof (item as Item).shotKey === 'string')) {
        shotRows(oldValue as Item[], newValue as Item[], bible, add);
        continue;
      }
      const bySlug = [...oldValue, ...newValue].every((item) => typeof (item as Item).slug === 'string');
      const keys = bySlug ? Array.from(new Set([...oldValue, ...newValue].map((item) => (item as Item).slug as string)))
        : Array.from({ length: Math.max(oldValue.length, newValue.length) }, (_, index) => index);
      keys.forEach((itemKey, index) => {
        const pick = (list: Item[]) => (bySlug ? list.find((item) => item.slug === itemKey) : list[index]);
        const oldItem = pick(oldValue as Item[]);
        const newItem = pick(newValue as Item[]);
        add({ label: itemLabel(key, newItem ?? oldItem, index), ...(same(oldItem, newItem) ? { before: readable(oldItem), after: readable(newItem) } : itemSides(oldItem, newItem)), ...(key === 'shots' ? { shot: true as const } : {}) }, same(oldItem, newItem));
      });
    } else add({ label: label(key), before: readable(oldValue), after: readable(newValue) }, same(oldValue, newValue));
  }
  return { changed, unchanged };
}

/** "9 unchanged shots", "2 unchanged fields", "9 unchanged shots and 1 field": a shot list counts its shots as shots. */
export function unchangedCount(rows: DiffRow[]): string {
  const shots = rows.filter((row) => row.shot).length;
  const fields = rows.length - shots;
  const n = (count: number, noun: string) => `${count} ${noun}${count === 1 ? '' : 's'}`;
  return `${[shots > 0 && n(shots, 'unchanged shot'), fields > 0 && (shots > 0 ? n(fields, 'field') : n(fields, 'unchanged field'))].filter(Boolean).join(' and ')}`;
}
