import { useCallback, useEffect, useRef, useState } from 'react';
import type { Document, EstimateResponse, Project, Shot } from '../../../shared';
import { type WorkshopApi, type WorkshopData } from '../../data/workshop';
import { latest } from '../../../shared/progress';
import { replaceUrl, useSearchParam } from '../../route';
import { usd } from '../../ui/SpendMeter';

export type WorkshopLoad = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: WorkshopData };

/** Loads a project's story and cast data once per mount; `refresh` reloads after a mutation without a loading flash. */
export function useWorkshopData(api: WorkshopApi, project: Project, episode: number) {
  const [load, setLoad] = useState<WorkshopLoad>({ status: 'loading' });
  const fetch = useCallback(() => api.load(project.id, episode), [api, project.id, episode]);
  const retry = useCallback(() => {
    setLoad({ status: 'loading' });
    fetch().then((data) => setLoad({ status: 'ready', data }), (error: unknown) => setLoad({ status: 'error', message: messageOf(error) }));
  }, [fetch]);
  // once per mount, as App does for projects: StrictMode's second run would hide the first load's error
  const loaded = useRef(false);
  useEffect(() => {
    if (loaded.current) return;
    loaded.current = true;
    retry();
  }, [retry]);
  const refresh = useCallback(async () => {
    const data = await fetch();
    setLoad({ status: 'ready', data });
    return data;
  }, [fetch]);
  // a switch between the free preview and paid AI changes every price: read them again, keeping unsaved edits on screen
  const mode = useRef(project.providerMode);
  const [repriceFailed, setRepriceFailed] = useState(false);
  useEffect(() => {
    if (mode.current === project.providerMode) return;
    mode.current = project.providerMode;
    setRepriceFailed(false);
    refresh().catch(() => setRepriceFailed(true));
  }, [project.providerMode, refresh]);
  // until then the prices on screen are the other mode's (a "$0 · free" button would queue a paid job): generate waits, with this reason
  const now = project.providerMode === 'fal' ? 'paid AI' : 'free preview';
  const repricing = load.status === 'ready' && load.data.estimates.documents.bible.provider !== project.providerMode
    ? (repriceFailed ? `The ${now} prices did not load, so generate stays off. Reload the page to try again.` : `Reading the ${now} prices. Generate opens when they arrive.`)
    : null;
  return { load, retry, refresh, repricing };
}

export const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Seconds since `since`, ticking once a second while set. */
export function useElapsed(since: number | undefined): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (since === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [since]);
  const seconds = since === undefined ? 0 : Math.max(0, Math.floor((now - since) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

/** Price shown inside a generate button, from the server's estimate: `$0 · free` for the free local preview, or the upper bound for fal (none while blocked, since the server priced no call). */
export const estimateLabel = (estimate: EstimateResponse) =>
  estimate.provider === 'mock' ? '$0 · free' : estimate.calls ? `up to ${usd(estimate.maxReservationUsdMicros)}` : undefined;

/** Why the server would refuse to queue this call, or null when it would take it. There is no bypass. */
export const blockedBy = (estimate: EstimateResponse) =>
  estimate.blockedReason ?? (estimate.wouldExceedCap ? `up to ${usd(estimate.maxReservationUsdMicros)} would pass the spend cap` : null);

/** What a failed call cost, in words: a $0 call (mock, or a job that was never queued) never charges; a paid call may have been charged until the ledger settles it. */
export const chargeNote = (micros: number) =>
  micros === 0 ? 'Nothing was charged.' : `It may have been charged up to ${usd(micros)}; the ledger settles it.`;

/** The shot `id` focuses: its board row, only while the latest shot list still has its ordinal. */
export const focusedShot = (id: string | null, data: WorkshopData): Shot | null => {
  const shot = data.shots.find((s) => s.id === id);
  const list = latest(data.documents, 'shot_list') as Extract<Document, { kind: 'shot_list' }> | undefined;
  return shot && list?.content.shots.some((s) => s.ordinal === shot.ordinal) ? shot : null;
};

/**
 * `?shot=<id>` (the inspector's "Edit in shot list") focuses that one shot, derived on every render from the URL and
 * the current data, so a load, refresh, save, or regeneration that drops the shot also drops the focus. A shot id
 * with nothing to focus leaves the URL, so a reload opens the normal workshop too.
 */
export function useFocusedShot(data: WorkshopData): Shot | null {
  const id = useSearchParam('shot');
  const shot = focusedShot(id, data);
  const stale = id !== null && !shot;
  useEffect(() => {
    if (stale) {
      const url = new URL(window.location.href);
      url.searchParams.delete('shot');
      replaceUrl(url.pathname + url.search);
    }
  }, [stale]);
  return shot;
}
