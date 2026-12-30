/**
 * the one rule for entity rows (shots, characters, props): a row is listed while its approved document names it.
 * a listed row with stale_at needs regeneration and stays regenerable; approving a current asset clears stale_at.
 * a retired row (retired_at set) left its document: it keeps its history but is never generated, counted, or assembled.
 */
export const listed = (alias?: string) => `${alias ? `${alias}.` : ''}retired_at IS NULL`;
