import type { ProviderMode } from '../../shared';

export function ModeBadge({ mode }: { mode: ProviderMode }) {
  return <span className={`mode ${mode}`}><span className="sq" aria-hidden="true" />{mode}<span className="x">{mode === 'fal' ? '· paid' : '· $0'}</span></span>;
}
