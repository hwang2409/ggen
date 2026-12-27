import { useRef, useState } from 'react';
import { ApiError } from '../../data/production';
import { Button } from '../../ui/Button';
import { AlertIcon, CheckIcon, CrossIcon } from '../../ui/icons';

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

/** One item of a mock batch approval. `label` names it when it fails ("Shot 04"); `approve` is its existing PATCH route. */
export type Approval = { id: string; label: string; approve: () => Promise<unknown> };
/** How a batch approval ended. `failed` names the item that stopped it; `remaining` holds the ids not approved, that one first. */
export type ApprovalReport = { noun: string; approved: number; total: number; failed: { label: string; cause: string } | null; remaining: string[] };

const plural = (n: number, noun: string) => `${n} mock ${n === 1 ? noun : `${noun}s`}`;
export const approveLabel = (n: number, noun: string) => `Approve ${plural(n, noun)}`;

/** Mock fast review: one approval route call at a time; the first refusal stops the rest, so nothing runs behind an error. Never throws. */
export async function approveEach(noun: string, items: Approval[]): Promise<ApprovalReport> {
  for (const [index, item] of items.entries()) {
    try {
      await item.approve();
    } catch (error) {
      return { noun, approved: index, total: items.length, failed: { label: item.label, cause: messageOf(error) }, remaining: items.slice(index).map((i) => i.id) };
    }
  }
  return { noun, approved: items.length, total: items.length, failed: null, remaining: [] };
}

/** What a batch write ended with: either screen's write runner (`useWrites` or `useMutations`) fits. */
type BatchOutcome = { status: 'busy' | 'failed' } | { status: 'written'; result: ApprovalReport };

/**
 * Mock fast review for one screen: runs one batch at a time, keeps its report, and offers a retry for only the
 * items of the stopped batch that are still ready. `busy` is true for the whole batch: the screen locks every
 * control that could approve or change a shown version until it ends, so the batch never overwrites a new choice.
 */
export function useFastReview<N extends string>(write: (noun: N, items: Approval[]) => Promise<BatchOutcome>) {
  const running = useRef(false);
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<ApprovalReport | null>(null);

  const approve = async (noun: N, items: Approval[]) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      const out = await write(noun, items);
      if (out.status === 'written') setReport(out.result);
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  /** The last batch's banner; `ready` holds what is approvable now, by noun, so the retry skips anything approved or changed since. */
  const banner = (ready: Record<N, Approval[]>, disabled = false) => {
    if (!report) return null;
    const retry = report.failed ? ready[report.noun as N].filter((i) => report.remaining.includes(i.id)) : [];
    return <ApprovalBanner report={report} retry={retry.length} busy={busy} disabled={disabled} onRetry={() => void approve(report.noun as N, retry)} />;
  };

  return { busy, approve, banner };
}

/** The batch's count, and on a stop: what was approved, why it stopped, and a retry for only the items still waiting. */
function ApprovalBanner({ report, retry, busy, disabled, onRetry }: { report: ApprovalReport; retry: number; busy: boolean; disabled: boolean; onRetry: () => void }) {
  if (!report.failed) {
    return (
      <div className="banner" role="status">
        <CheckIcon className="i size-[18px] text-fg-3" />
        <p className="flex-1 text-13 text-fg-2"><span className="what">Approved {plural(report.approved, report.noun)}.</span> Every earlier version is kept.</p>
      </div>
    );
  }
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
