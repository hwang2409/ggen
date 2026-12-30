import { useRef, useState } from 'react';
import type { WorkshopData } from '../../data/workshop';
import { Button } from '../../ui/Button';
import { AlertIcon } from '../../ui/icons';
import { refused, useLifetime } from '../production/useWrites';
import { messageOf } from './useWorkshop';

/** `failed`: the write did not commit, so nothing changed. `written`: it committed; `data` is null when the reload after it failed. */
export type Outcome<T> = { status: 'busy' } | { status: 'failed'; error: string } | { status: 'written'; result: T; data: WorkshopData | null };

export type Mutation<T> = {
  /** `signal` aborts when the screen unmounts. */
  write: (signal: AbortSignal) => Promise<T>;
  /** Runs once the write has committed, before the reload: clear drafts here, never earlier. */
  committed?: (result: T) => void;
  /** What the committed write did, from its own result: "Saved as v3". */
  written: (result: T) => string;
};

/**
 * The one owner of screen writes. Each write runs once per key at a time, and nothing beside a running batch (`refused`); then the screen reloads. A failed write
 * changes nothing; a failed reload after a committed write is reported as such, and its retry only reloads.
 * `pending` holds the caller's tag per running key, for busy states.
 */
export function useMutations<P>(refresh: () => Promise<WorkshopData>) {
  const running = useRef(new Set<string>());
  const lifetime = useLifetime();
  const [pending, setPending] = useState<Record<string, P>>({});
  const [unrefreshed, setUnrefreshed] = useState<{ title: string; detail: string } | null>(null);
  const [reloading, setReloading] = useState(false);
  const [approvalLocked, setApprovalLocked] = useState(false);
  const approvalLock = useRef(false);
  const beginApproval = () => {
    if (approvalLock.current) return false;
    approvalLock.current = true;
    setApprovalLocked(true);
    return true;
  };
  const endApproval = () => {
    approvalLock.current = false;
    setApprovalLocked(false);
  };
  const confirming = useRef(false);
  /** Runs the confirmed approval held by the lock, then ends the lock. A second confirm in the same tick is ignored, so it cannot end the lock while the first still writes. */
  const confirmApproval = async (write: () => Promise<void>) => {
    if (!approvalLock.current || confirming.current) return;
    confirming.current = true;
    try { await write(); } finally { confirming.current = false; endApproval(); }
  };

  const reload = async () => {
    setReloading(true);
    try {
      await refresh();
      setUnrefreshed(null);
    } catch (error) {
      setUnrefreshed((u) => u && { ...u, detail: messageOf(error) });
    } finally {
      setReloading(false);
    }
  };

  const run = async <T,>(key: string, tag: P, { write, committed, written }: Mutation<T>): Promise<Outcome<T>> => {
    if (refused(running.current, key)) return { status: 'busy' };
    running.current.add(key);
    setPending((p) => ({ ...p, [key]: tag }));
    try {
      let result: T;
      try {
        result = await write(lifetime.current.signal);
      } catch (error) {
        return { status: 'failed', error: messageOf(error) };
      }
      committed?.(result);
      const title = `${written(result)}, but the screen could not refresh.`;
      try {
        const data = await refresh();
        setUnrefreshed(null);
        return { status: 'written', result, data };
      } catch (error) {
        setUnrefreshed({ title, detail: messageOf(error) });
        return { status: 'written', result, data: null };
      }
    } finally {
      running.current.delete(key);
      setPending((p) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== key)));
    }
  };

  const refreshAlert = (className?: string) => unrefreshed && (
    <div className={['banner err', className].filter(Boolean).join(' ')} role="alert">
      <AlertIcon className="i size-[18px] text-red-text" />
      <div className="flex-1 flex flex-col gap-0.5">
        <span className="what">{unrefreshed.title}</span>
        <span className="text-12 text-fg-3">{unrefreshed.detail}. The change is stored; reloading shows it and writes nothing.</span>
      </div>
      <Button size="sm" busy={reloading} onClick={() => void reload()}>Reload</Button>
    </div>
  );

  return { run, pending, refreshAlert, approvalLocked, beginApproval, endApproval, confirmApproval };
}
