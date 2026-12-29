import type { ProviderMode } from '../../shared';

// narrow screens drop the long half so the top bar keeps room for the project title
export function ModeBadge({ mode }: { mode: ProviderMode }) {
  return <span className={`mode ${mode}`}><span className="sq" aria-hidden="true" /><span>{mode === 'fal' ? <>paid AI<span className="long"> (fal.ai)</span></> : <>free<span className="long"> local preview</span></>}</span></span>;
}
