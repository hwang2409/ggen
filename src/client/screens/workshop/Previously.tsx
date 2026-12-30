import { useEffect, useState } from 'react';
import type { BibleInput, SeriesMemory } from '../../../shared';
import { loadEpisodeMemory } from '../../data/api';
import { Button } from '../../ui/Button';

export function useEpisodeMemory(projectId: string, episode: number) {
  const [memory, setMemory] = useState<SeriesMemory | null>(null);
  const [error, setError] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (episode < 2) return;
    let active = true;
    loadEpisodeMemory(projectId, episode).then(
      (result) => { if (active) setMemory(result); },
      () => { if (active) setError(true); },
    );
    return () => { active = false; };
  }, [projectId, episode, retry]);
  return { memory, error, retry: () => { setError(false); setRetry((n) => n + 1); } };
}

export function Previously({ data: { memory, error, retry }, bible }: { data: ReturnType<typeof useEpisodeMemory>; bible?: BibleInput }) {
  return <section className="ctx-group wrap-anywhere" aria-label="Previously">
    <h2 className="sec-h">Previously</h2>
    {error ? <><p className="text-13 text-fg-2" role="alert">Continuity did not load.</p><Button size="sm" onClick={retry}>Try again</Button></>
      : !memory ? <p className="text-13 text-fg-3" role="status">Loading previous episodes…</p>
        : <>
          {memory.episodes.length === 0 && <p className="text-13 text-fg-3">No earlier scripts are approved.</p>}
          {memory.episodes.map((item) => <div key={item.number}>
            <h3 className="text-13 font-medium">Ep {item.number} · {item.title}</h3>
            {item.happened ? <ul className="list-disc pl-4 text-fg-2 text-13">{item.happened.map((event, index) => <li key={index}>{event}</li>)}</ul>
              : <p className="text-13 text-fg-3">No events recorded.</p>}
          </div>)}
          {memory.openThreads.length > 0 && <div><h3 className="text-13 font-medium">Open threads</h3><ul className="list-disc pl-4 text-13 text-fg-2">{memory.openThreads.map((thread, index) => <li key={index}>{thread}</li>)}</ul></div>}
          {Object.keys(memory.characterState).length > 0 && <div><h3 className="text-13 font-medium">Character state</h3><dl className="text-13 text-fg-2">{Object.entries(memory.characterState).map(([slug, state]) =>
            <div className="mt-1" key={slug}><dt className="inline font-medium">{bible?.characters.find((character) => character.slug === slug)?.name ?? slug}: </dt><dd className="inline">{state}</dd></div>)}</dl></div>}
        </>}
  </section>;
}
