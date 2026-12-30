import type { Asset } from './schema/index.js';

export const NEUTRAL_PROP_REFERENCE_RULE_VERSION = 3;

export function referenceNeutralAppearance(reference: Asset | undefined): string | undefined {
  const { metadata } = reference ?? {};
  const value = metadata && typeof metadata === 'object' && 'neutralAppearance' in metadata ? metadata.neutralAppearance : undefined;
  return typeof value === 'string' && value.trim() ? value : undefined;
}

export function predatesNeutralPropRule(reference: Asset | undefined): boolean {
  if (reference?.provider !== 'fal') return false;
  const metadata = reference.metadata as { propReferenceRule?: unknown; neutralAppearanceAuthored?: unknown } | null;
  const rule = metadata?.propReferenceRule;
  if (rule === 2 && metadata?.neutralAppearanceAuthored === true) return false;
  return (typeof rule === 'number' ? rule : 0) < NEUTRAL_PROP_REFERENCE_RULE_VERSION;
}
