import { useEffect, useRef, useState } from 'react';
import { ApiError } from '../../data/production';
import { Button } from '../../ui/Button';
import { AlertIcon, CheckIcon, CrossIcon } from '../../ui/icons';

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** A write that did not commit: nothing changed. `key` is the write's key; `status` and `code` are the route's HTTP status and `error` code when it refused. */
export type WriteFailure = { message: string; key?: string; status?: number; code?: string; kind?: 'keyframe' | 'end frame' | 'clip' };

/** `busy`: the same write is already running, so nothing was sent. `failed`: nothing changed. `written`: it committed. */
export type Outcome<T> = { status: 'busy' } | { status: 'failed'; failure: WriteFailure } | { status: 'written'; result: T };

/** The key of a batch approval. While it runs, a screen's write owner refuses every other write, so the batch never meets a new choice. */
export const BATCH = 'batch-approve';
/** The one exclusion rule of both write owners (`useWrites`, `useMutations`): one write per key, and nothing beside a running batch. */
export const refused = (running: ReadonlySet<string>, key: string) => running.has(key) || running.has(BATCH);
/** A write owner's lifetime: its signal aborts when the screen unmounts, so a write it started (a batch) sends nothing more. */
export function useLifetime() {
  const lifetime = useRef(new AbortController());
  useEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);
  return lifetime;
}

/**
 * The one owner of production writes (generate, retry, use this version, assemble, prompt edits, cancel, batch approval).
 * One write per key at a time, so a double click sends nothing new; nothing else while a batch runs (`refused`). The write's own result is the truth:
 * a failed write changes nothing and is reported; a committed write is never repeated, and when the reload
 * after it fails, the screen says the write is done and offers a retry that only reloads.
 */
export function useWrites(reload: () => Promise<unknown>) {
  const running = useRef(new Set<string>());
  const lifetime = useLifetime();
  const [pending, setPending] = useState<string[]>([]);
  // the key of the newest write started: a batch's report belongs on screen only until the next write begins
  const [latest, setLatest] = useState<string | null>(null);
  const [failure, setFailure] = useState<WriteFailure | null>(null);
  const [unrefreshed, setUnrefreshed] = useState<{ title: string; detail: string } | null>(null);
  const [reloading, setReloading] = useState(false);

  // A null message means the action stopped at a read-only preview, so there is nothing to reload.
  const run = async <T,>(key: string, write: (signal: AbortSignal) => Promise<T>, written: (result: T) => string | null): Promise<Outcome<T>> => {
    if (refused(running.current, key)) return { status: 'busy' };
    running.current.add(key);
    setPending((keys) => [...keys, key]);
    setLatest(key);
    setFailure(null);
    try {
      let result: T;
      try {
        result = await write(lifetime.current.signal);
      } catch (error) {
        const failed = { message: messageOf(error), key, ...(error instanceof ApiError && { status: error.status, code: error.code }) };
        setFailure(failed);
        return { status: 'failed', failure: failed };
      }
      const message = written(result);
      if (message === null) return { status: 'written', result };
      try {
        await reload();
        setUnrefreshed(null);
      } catch (error) {
        setUnrefreshed({ title: `${message}, but the board could not refresh.`, detail: messageOf(error) });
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

  return { run, busy: pending.length > 0, isPending: (key: string) => pending.includes(key), latest, failure, setFailure, refreshAlert };
}

/**
 * One item of a mock batch approval on cast (the board approves its batch in one write). `label` names it when it fails ("Julian Vance"); `assetId` is the version it approves; `approve` is its
 * existing PATCH route with `expectedApprovedId: null`, so the server refuses it (409 `approval changed`) once anything is approved there.
 */
export type Approval = { id: string; label: string; assetId: string; approve: () => Promise<unknown> };
/** How a batch approval ended. `failed` names the item that stopped it; `remaining` holds the ids not approved, that one first. */
export type ApprovalReport = { noun: string; approved: number; total: number; failed: { label: string; cause: string } | null; remaining: string[] };

export const plural = (n: number, noun: string) => `${n} ${n === 1 ? noun : `${noun}s`}`;
export const approveLabel = (n: number, noun: string) => `Approve ${plural(n, noun)}`;

/**
 * Cast fast review: one approval route call at a time. Before each call it reads what is approvable now (`latest`) and skips
 * an item no longer offered with the same version; the server refuses one approved between that read and the write. So a choice made
 * any other way since the batch began is never overwritten. The first refusal stops the rest, so nothing runs behind an error;
 * so does `signal` (the screen closed). Never throws.
 */
export async function approveEach(noun: string, items: Approval[], latest: () => Promise<Approval[]>, signal: AbortSignal): Promise<ApprovalReport> {
  let approved = 0;
  for (const [index, item] of items.entries()) {
    try {
      signal.throwIfAborted();
      if (!(await latest()).some((i) => i.id === item.id && i.assetId === item.assetId)) continue;
      signal.throwIfAborted();
      await item.approve();
      approved += 1;
    } catch (error) {
      const cause = error instanceof ApiError && error.code === 'approval changed' ? 'it was changed elsewhere meanwhile' : messageOf(error);
      return { noun, approved, total: items.length, failed: { label: item.label, cause }, remaining: items.slice(index).map((i) => i.id) };
    }
  }
  return { noun, approved, total: items.length, failed: null, remaining: [] };
}

/** What a batch write ended with: either screen's write runner (`useWrites` or `useMutations`) fits. */
type BatchOutcome = { status: 'busy' | 'failed' } | { status: 'written'; result: ApprovalReport };

/**
 * Cast fast review: keeps the last batch's report and offers a retry for only the items of the stopped
 * batch that are still ready. The screen's write owner runs the batch under `BATCH`, refuses a second one and every
 * other write while it runs; `busy` is that owner's state, which also locks the screen's write controls.
 */
export function useFastReview<N extends string>(write: (noun: N, items: Approval[]) => Promise<BatchOutcome>, busy: boolean) {
  const [report, setReport] = useState<ApprovalReport | null>(null);

  const approve = async (noun: N, items: Approval[]) => {
    const out = await write(noun, items);
    if (out.status === 'written') setReport(out.result);
  };

  /** The last batch's banner; `ready` holds what is approvable now, by noun, so the retry skips anything approved or changed since. */
  const banner = (ready: Record<N, Approval[]>, disabled = false) => {
    if (!report) return null;
    const retry = report.failed ? ready[report.noun as N].filter((i) => report.remaining.includes(i.id)) : [];
    return <ApprovalBanner report={report} retry={retry.length} busy={busy} disabled={disabled} onRetry={() => void approve(report.noun as N, retry)} />;
  };

  return { busy, approve, banner };
}

/** A batch that committed whole: its count. */
export function ApprovedBanner({ noun, count, skipped = 0 }: { noun: string; count: number; skipped?: number }) {
  return (
    <div className="banner" role="status">
      <CheckIcon className="i size-[18px] text-fg-3" />
      <p className="flex-1 text-13 text-fg-2">
        <span className="what num">Approved {skipped > 0 ? `${count} of ${plural(count + skipped, noun)}` : plural(count, noun)}.</span>
        {skipped > 0 && ` Skipped ${skipped} approved or changed meanwhile.`} Every earlier version is kept.
      </p>
    </div>
  );
}

/** The batch's count, and on a stop: what was approved, why it stopped, and a retry for only the items still waiting. */
function ApprovalBanner({ report, retry, busy, disabled, onRetry }: { report: ApprovalReport; retry: number; busy: boolean; disabled: boolean; onRetry: () => void }) {
  if (!report.failed) return <ApprovedBanner noun={report.noun} count={report.approved} skipped={report.total - report.approved} />;
  return (
    <div className="banner err" role="alert">
      <CrossIcon className="i size-[18px] text-red-text" />
      <div className="flex-1 flex flex-col gap-0.5">
        <span className="what num">Approved {report.approved} of {plural(report.total, report.noun)}.</span>
        <span className="text-13 text-fg-2">{report.failed.label} was not approved: {report.failed.cause}. The batch stopped there; what was approved stays approved.</span>
      </div>
      {retry > 0 && <Button size="sm" busy={busy} disabled={disabled} onClick={onRetry}>Approve {retry} remaining</Button>}
    </div>
  );
}
