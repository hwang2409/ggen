import type { Document } from './schema';

type ShotList = Extract<Document, { kind: 'shot_list' }>;

/**
 * What production is built from, and what blocks its next step. The board, the review page and its delivery checks all read this.
 * - `none`: no shot list was ever approved, so there are no shots.
 * - `current`: `list` is approved and nothing newer waits.
 * - `draft`: `list` is approved and in production; `newest` is a newer draft that waits for approval or a discard.
 * - `stale`: `list`, the last approved one, went stale (the script or the guide changed); `newest` is the newest version.
 * Until a `draft` or `stale` state is settled on the story page, the edit is not rebuilt. `discard`: the newest version when it may be discarded.
 */
export type ShotListState =
  | { kind: 'none'; newest: ShotList | null }
  | { kind: 'current' | 'draft' | 'stale'; list: ShotList; newest: ShotList; discard: ShotList | null };

export function shotListState(documents: Document[], hasShots: boolean): ShotListState {
  const lists = documents.filter((d): d is ShotList => d.kind === 'shot_list').sort((a, b) => b.version - a.version);
  const newest = lists[0] ?? null;
  // the last approval is what the shot rows were made from; shortcut: a list made stale before approval times were stored
  // (migration 0014) has none, so with shots on the board the newest stale version stands in
  const list = lists.find((d) => d.status === 'approved')
    ?? lists.filter((d) => d.approvedAt).sort((a, b) => b.approvedAt!.localeCompare(a.approvedAt!))[0]
    ?? (hasShots ? lists.find((d) => d.status === 'stale') : undefined);
  if (!list || !newest) return { kind: 'none', newest };
  const discard = discardable(newest, documents) ? newest : null;
  if (list.status !== 'approved') return { kind: 'stale', list, newest, discard };
  return { kind: newest === list ? 'current' : 'draft', list, newest, discard };
}

/**
 * A draft the user may throw away (`DELETE /api/documents/:id` checks the same rule): the newest version of its kind, never approved,
 * with an older version to fall back to, and no other version written from it.
 */
export function discardable(document: Document | null | undefined, documents: Document[]): boolean {
  if (!document || document.status !== 'draft' || document.approvedAt) return false;
  const kin = documents.filter((d) => d.kind === document.kind);
  return kin.every((d) => d.version <= document.version) && kin.some((d) => d.version < document.version)
    && !documents.some((d) => d.sourceDocumentId === document.id);
}

/** One plain line for a state that blocks the rebuild: what changed and what to do next; null when nothing blocks it. */
export type ShotListBlocker = { title: string; detail: string; marker: string } | null;
export function shotListBlocker(state: ShotListState): ShotListBlocker {
  if (state.kind === 'none' || state.kind === 'current') return null;
  const { list, newest } = state;
  if (state.kind === 'draft') {
    return { title: `Shot list v${newest.version} draft is waiting`, detail: `Production keeps the approved v${list.version} until you approve the draft or discard it.`, marker: `shot list v${newest.version} draft waiting` };
  }
  if (newest.status === 'draft') {
    return { title: `The shot list changed (v${newest.version} draft)`, detail: 'Approve it on the story page, then make the new frames.', marker: 'shot list changed' };
  }
  return { title: `Shot list v${newest.version} is stale`, detail: 'The story changed after it was approved. Write a new shot list on the story page, or keep this one, then make the new frames.', marker: 'shot list changed' };
}
