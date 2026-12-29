import type { BibleInput, Project } from './schema/index.js';

type VisualRules = BibleInput['visualRules'];
export type BibleStyle = NonNullable<VisualRules['style']>;

const animeBrief = {
  linework: 'Clean tapered ink contours, with bold outer edges and sparse interior lines.',
  shading: 'Flat cel fills with one crisp shadow shape per form; restrained graphic highlights.',
  characterDesign: 'Original faces and distinct readable silhouettes. Preserve each subject’s established identity and wardrobe.',
  framing: 'Clear silhouettes and uncluttered vertical staging; hold room for reaction poses and visible identity anchors.',
};

export function styleFromSeed(seed: Project['styleSeed']): BibleStyle {
  return seed.mode === 'anime' ? { ...seed, brief: { ...animeBrief } } : { ...seed };
}

export function effectiveStyle({ style, palette, lensLighting }: VisualRules) {
  const mode = style?.mode ?? 'photoreal';
  const brief = style?.brief ?? animeBrief;
  return {
    mode,
    brief: mode === 'anime' ? {
      linework: brief.linework,
      shading: brief.shading,
      characterDesign: brief.characterDesign,
      framing: brief.framing,
    } : undefined,
    palette,
    lensLighting,
  };
}

/** Stable comparison key; provenance does not condition media. */
export function styleFingerprint(visualRules: VisualRules): string {
  return JSON.stringify(effectiveStyle(visualRules));
}
