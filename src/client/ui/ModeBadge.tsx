import type { ProviderMode } from '../../shared';

// narrow screens drop the long half so the top bar keeps room for the project title; `bare` leaves out the chip, for a caller that is the chip itself
export function ModeBadge({ mode, bare = false }: { mode: ProviderMode; bare?: boolean }) {
  const inner = <><span className="sq" aria-hidden="true" /><span>{mode === 'fal' ? <>paid AI<span className="long"> (fal.ai)</span></> : <>free<span className="long"> local preview</span></>}</span></>;
  return bare ? inner : <span className={`mode ${mode}`}>{inner}</span>;
}
