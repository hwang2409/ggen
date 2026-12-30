import type { Asset } from './schema/index.js';

export const NEUTRAL_PROP_REFERENCE_RULE_VERSION = 1;

export function predatesNeutralPropRule(reference: Asset | undefined): boolean {
  if (reference?.provider !== 'fal') return false;
  const { metadata } = reference;
  const rule = metadata && typeof metadata === 'object' && 'propReferenceRule' in metadata ? metadata.propReferenceRule : undefined;
  return (typeof rule === 'number' ? rule : 0) < NEUTRAL_PROP_REFERENCE_RULE_VERSION;
}
