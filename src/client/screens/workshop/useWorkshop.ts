import { useCallback, useEffect, useRef, useState } from 'react';
import type { Project } from '../../../shared';
import type { SpendSummary } from '../../data/fixtures';
import type { WorkshopApi, WorkshopData } from '../../data/workshop';
import { spendLevel, usd } from '../../ui/SpendMeter';

export type WorkshopLoad = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: WorkshopData };

/** Loads a project's story and cast data once per mount; `refresh` reloads after a mutation without a loading flash. */
export function useWorkshopData(api: WorkshopApi, project: Project) {
  const [load, setLoad] = useState<WorkshopLoad>({ status: 'loading' });
  const fetch = useCallback(() => api.load(project), [api, project]);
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
  return { load, retry, refresh };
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

/** Price shown inside a generate button: exact upper bound for fal, `$0` for mock. */
export const estimateLabel = (micros: number) => (micros === 0 ? '$0' : usd(micros));

/** Paid generation turns off at the planned stop; mock never locks. */
export const paidLocked = (project: Project, spend: SpendSummary) => project.providerMode === 'fal' && spendLevel(spend) === 'stop';

/** What a failed call cost, in words: mock never charges, a fal call may have been charged until the ledger settles it. */
export const chargeNote = (project: Project, micros: number) =>
  project.providerMode === 'mock' ? 'Nothing was charged.' : `It may have been charged up to ${usd(micros)}; the ledger settles it.`;
