import type { Asset } from './schema/index.js';

// Also used to recognize the rule in the stored generation prompt.
export const NEUTRAL_PROP_REFERENCE_RULE = 'Show the prop in its neutral initial state, before any story-driven change (for example, a lantern is unlit).';

export function predatesNeutralPropRule(reference: Asset | undefined): boolean {
  const prompt = reference?.prompt?.trim();
  // Mock references do not use the image prompt; missing provenance is not evidence of age.
  return reference?.provider === 'fal' && Boolean(prompt && !prompt.includes(NEUTRAL_PROP_REFERENCE_RULE));
}
