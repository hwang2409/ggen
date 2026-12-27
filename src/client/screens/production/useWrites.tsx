import { useRef, useState } from 'react';
import { ApiError } from '../../data/production';
import { Button } from '../../ui/Button';
import { AlertIcon } from '../../ui/icons';

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A write that did not commit: nothing changed. `status` is the route's HTTP status when it refused. */
export type WriteFailure = { message: string; status?: number };

/** `busy`: the same write is already running, so nothing was sent. `failed`: nothing changed. `written`: it committed. */
export type Outcome<T> = { status: 'busy' } | { status: 'failed'; failure: WriteFailure } | { status: 'written'; result: T };

/**
 * The one owner of production writes (generate, retry, use this version, assemble, prompt edits, cancel).
 * One write per key at a time, so a double click sends nothing new. The write's own result is the truth:
 * a failed write changes nothing and is reported; a committed write is never repeated, and when the reload
 * after it fails, the screen says the write is done and offers a retry that only reloads.
 */
export function useWrites(reload: () => Promise<unknown>) {
  const running = useRef(new Set<string>());
  const [pending, setPending] = useState<string[]>([]);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [unrefreshed, setUnrefreshed] = useState<{ title: string; detail: string } | null>(null);
  const [reloading, setReloading] = useState(false);

  const run = async <T,>(key: string, write: () => Promise<T>, written: (result: T) => string): Promise<Outcome<T>> => {
    if (running.current.has(key)) return { status: 'busy' };
    running.current.add(key);
    setPending((keys) => [...keys, key]);
    setFailure(null);
    try {
      let result: T;
      try {
        result = await write();
      } catch (error) {
        const failed = { message: messageOf(error), ...(error instanceof ApiError && { status: error.status }) };
        setFailure(failed);
        return { status: 'failed', failure: failed };
      }
      try {
        await reload();
        setUnrefreshed(null);
      } catch (error) {
        setUnrefreshed({ title: `${written(result)}, but the board could not refresh.`, detail: messageOf(error) });
      }
      return { status: 'written', result };
    } finally {
      running.current.delete(key);
      setPending((keys) => keys.filter((k) => k !== key));
    }
  };

  const retryReload = async () => {
    setReloading(true);
    try {
      await reload();
      setUnrefreshed(null);
    } catch (error) {
      setUnrefreshed((u) => u && { ...u, detail: messageOf(error) });
    } finally {
      setReloading(false);
    }
  };

  const refreshAlert = unrefreshed && (
    <div className="banner err" role="alert">
      <AlertIcon className="i size-[18px] text-red-text" />
      <div className="flex-1 flex flex-col gap-0.5">
        <span className="what">{unrefreshed.title}</span>
        <span className="text-13 text-fg-2">{unrefreshed.detail}. The change is stored; reloading shows it and writes nothing.</span>
      </div>
      <Button size="sm" busy={reloading} onClick={() => void retryReload()}>Reload</Button>
    </div>
  );

  return { run, busy: pending.length > 0, isPending: (key: string) => pending.includes(key), failure, setFailure, refreshAlert };
}
