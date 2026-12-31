import { AlertIcon, CheckIcon, CrossIcon } from './icons';

export type StatusTone = 'draft' | 'approved' | 'stale' | 'queued' | 'generating' | 'downloading' | 'complete' | 'failed' | 'warn';

/** A shape plus a word: status never relies on color alone. */
export function StatusMarker({ tone, children }: { tone: StatusTone; children: string }) {
  const mark = tone === 'complete' ? <CheckIcon /> : tone === 'failed' ? <CrossIcon /> : tone === 'warn' ? <AlertIcon /> : <span className="d" />;
  return <span className={`st ${tone}`}><span aria-hidden="true" className="contents">{mark}</span>{children}</span>;
}
