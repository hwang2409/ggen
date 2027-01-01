import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SpendSummary } from '../../data/fixtures';
import { type Production, type ProductionApi } from '../../data/production';
import { isActive } from '../../../shared/progress';

export type ProductionLoad = { status: 'loading' } | { status: 'error'; message: string } | { status: 'ready'; data: Production };

/** Polling interval while a job runs (plan.md §3: 1.5–2 s, no SSE). */
export const pollMs = 1500;

/**
 * Loads the project's production and polls it while any job is queued or running, so cards, the job row,
 * and the spend meter move together. Jobs live on the server, so a refresh picks the same job up again.
 * App owns spend: each load hands its spend to `onSpend`, and the screen reads `spend` back, so a resume in the ledger
 * unlocks paid work here at once.
 */
export function useProduction(api: ProductionApi, spend: SpendSummary | null, onSpend: (spend: SpendSummary) => void) {
  const [load, setLoad] = useState<ProductionLoad>({ status: 'loading' });

  /** Reads the production once; throws on failure and keeps what is on screen. The write owner uses this. */
  const reload = useCallback(async () => {
    const data = await api.load();
    setLoad({ status: 'ready', data });
    onSpend(data.spend);
    return data;
  }, [api, onSpend]);

  const refresh = useCallback(async () => {
    try { await reload(); } catch (error) {
      setLoad({ status: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }, [reload]);

  useEffect(() => { void refresh(); }, [refresh]);

  const running = load.status === 'ready' && load.data.jobs.some(isActive);
  useEffect(() => {
    if (!running) return;
    const timer = setTimeout(() => void refresh(), pollMs);
    return () => clearTimeout(timer);
  }, [running, load, refresh]);

  const shown = useMemo<ProductionLoad>(() => (load.status === 'ready' && spend ? { status: 'ready', data: { ...load.data, spend } } : load), [load, spend]);
  return { load: shown, reload, retry: () => { setLoad({ status: 'loading' }); void refresh(); } };
}

/** Re-renders every second while `on`, for elapsed clocks between polls. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [on]);
  return on ? now : Date.now();
}
