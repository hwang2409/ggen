import { useRef, useState } from 'react';
import type { Episode } from '../../shared';
import { ApiError, createEpisode } from '../data/api';
import { navigate, stagePath } from '../route';
import { Button } from './Button';
import { ArrowRightIcon } from './icons';

export function NextEpisode({ projectId, reason, onCreated, refreshEpisodes }: { projectId: string; reason?: string; onCreated: (episode: Episode) => void; refreshEpisodes: () => Promise<void> }) {
  const pending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const next = async () => {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError(null);
    const origin = window.location.pathname + window.location.search;
    try {
      const episode = await createEpisode(projectId);
      onCreated(episode);
      if (window.location.pathname + window.location.search === origin) navigate(stagePath(projectId, 'story', episode.number));
    } catch (failure) {
      if (failure instanceof ApiError && failure.status === 409) await refreshEpisodes();
      setError(failure instanceof ApiError && failure.status === 409 ? failure.code ?? failure.message
        : failure instanceof Error ? failure.message : String(failure));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  };
  return <div className="flex flex-col items-start gap-2">
    <Button disabled={Boolean(reason)} busy={busy} onClick={() => void next()}>Next episode<ArrowRightIcon /></Button>
    {reason && <p className="text-13 text-fg-3">{reason}</p>}
    {error && !reason && <p role="alert" className="text-13 text-red-text">{error}</p>}
  </div>;
}
