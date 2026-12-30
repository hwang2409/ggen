import { useState } from 'react';
import { shotListBlocker } from '../../../shared/shot-list-state';
import type { Production } from '../../data/production';
import { Link, stagePath } from '../../route';
import { Button } from '../../ui/Button';
import { AlertIcon, ArrowRightIcon } from '../../ui/icons';

/**
 * The board's and review's one line about a shot list that blocks the next step (`shotListBlocker`): what changed, one link to the
 * story page, and a discard for a draft nobody approved. Discard asks once in place: the draft is deleted, not kept as a version.
 */
export function ShotListNotice({ projectId, data, primary, busy, failure, onDiscard }: {
  projectId: string; data: Production; primary: boolean; busy: boolean; failure: string | null; onDiscard: (documentId: string) => void;
}) {
  const [asking, setAsking] = useState(false);
  const state = data.shotList;
  const blocker = shotListBlocker(state);
  if (!blocker || state.kind === 'none') return null;
  const draft = state.discard;
  return (
    <div className="banner shot-list-notice" role="status" aria-label="Shot list">
      <AlertIcon className={`i size-[18px] ${state.kind === 'stale' ? 'text-amber' : 'text-fg-3'}`} />
      <div className="flex-1 min-w-[240px] flex flex-col gap-0.5">
        <span className="what">{asking && draft ? `Discard shot list v${draft.version}?` : blocker.title}</span>
        <span className="text-13 text-fg-2">{asking && draft ? `It is deleted, not kept as a version. Production keeps v${state.list.version}.` : blocker.detail}</span>
        {failure && <span className="text-13 text-red-text">The draft was not discarded: {failure.replace(/\.$/, '')}. Nothing changed.</span>}
      </div>
      {asking && draft ? (
        <div className="flex items-center gap-2">
          <Button variant="text" size="sm" disabled={busy} onClick={() => setAsking(false)}>Keep v{draft.version}</Button>
          <Button size="sm" busy={busy} disabled={busy} onClick={() => onDiscard(draft.id)}>Discard v{draft.version}</Button>
        </div>
      ) : (
        <div className="flex items-center gap-2">
          {draft && <Button variant="text" size="sm" disabled={busy} onClick={() => setAsking(true)}>Discard v{draft.version}</Button>}
          <Link href={stagePath(projectId, 'story')} className={`btn ${primary ? 'primary' : 'secondary'} sm no-underline`}>{state.kind === 'draft' ? 'Review shot list' : 'Open shot list'}<ArrowRightIcon /></Link>
        </div>
      )}
    </div>
  );
}
