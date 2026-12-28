import type { ContentOf } from '../../data/workshop';
import type { DocumentKind } from '../../../shared';

type DiffRow = { label: string; before: string; after: string };

const labels: Record<string, string> = {
  premise: 'Premise', tone: 'Tone', audience: 'Audience', visualRules: 'Visual rules', continuityNotes: 'Continuity notes',
  targetSeconds: 'Target length', beats: 'Beats', hook: 'Hook', cliffhanger: 'Cliffhanger', shots: 'Shots',
};
const label = (key: string) => labels[key] ?? key.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());
const readable = (value: unknown): string => {
  if (value === null || value === undefined || value === '') return '—';
  if (Array.isArray(value)) return value.length ? value.map(readable).join('\n') : '—';
  if (typeof value === 'object') return Object.entries(value as Record<string, unknown>).map(([key, entry]) => `${label(key)}: ${readable(entry)}`).join('\n');
  return String(value);
};

/** Makes a small, human-readable field diff for the three known workshop schemas. */
export function versionDiff(kind: DocumentKind, before: ContentOf<DocumentKind>, after: ContentOf<DocumentKind>): DiffRow[] {
  const rows: DiffRow[] = [];
  const keys = Array.from(new Set([...Object.keys(before), ...Object.keys(after)]));
  for (const key of keys) {
    const oldValue = (before as Record<string, unknown>)[key];
    const newValue = (after as Record<string, unknown>)[key];
    if (JSON.stringify(oldValue) === JSON.stringify(newValue)) continue;
    if (kind === 'shot_list' && key === 'shots' && Array.isArray(oldValue) && Array.isArray(newValue)) {
      const count = Math.max(oldValue.length, newValue.length);
      for (let index = 0; index < count; index += 1) {
        const oldShot = oldValue[index];
        const newShot = newValue[index];
        if (JSON.stringify(oldShot) !== JSON.stringify(newShot)) rows.push({
          label: `Shot ${newShot?.ordinal ?? oldShot?.ordinal ?? index + 1}`,
          before: readable(oldShot),
          after: readable(newShot),
        });
      }
    } else rows.push({ label: label(key), before: readable(oldValue), after: readable(newValue) });
  }
  return rows;
}

export type { DiffRow };
