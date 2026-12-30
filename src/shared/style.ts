import type { BibleInput, Project } from './schema/index.js';

type VisualRules = BibleInput['visualRules'];
export type BibleStyle = NonNullable<VisualRules['style']>;

const animeBrief = {
  linework: 'Clean tapered ink contours, with bold outer edges and sparse interior lines.',
  shading: 'Flat cel fills with one crisp shadow shape per form; restrained graphic highlights.',
  characterDesign: 'Original faces and distinct readable silhouettes. Preserve each subject’s established identity and wardrobe.',
  framing: 'Clear silhouettes and uncluttered vertical staging; hold room for reaction poses and visible identity anchors.',
};

const animeStoryDefaults = {
  namingConventions: 'Use original Japanese names and Japanese-language naming patterns.',
  worldConventions: 'Choose a Japan-based or anime-typical locale and an era that fits the premise: contemporary neighborhoods, rural towns, or a coherent imagined world.',
  castConventions: 'Draw on mainstream Japanese anime archetypes that suit the conflict, such as a quietly determined lead, guarded rival, or perceptive confidant.',
  characterDesign: 'Expressive eyes, simplified but distinct faces, readable hair silhouettes, genre-appropriate proportions, and everyday or genre-specific wardrobe. Preserve original identities.',
};

export function animeStoryBrief(style: BibleStyle) {
  const brief = style.brief;
  return {
    namingConventions: brief?.namingConventions ?? animeStoryDefaults.namingConventions,
    worldConventions: brief?.worldConventions ?? animeStoryDefaults.worldConventions,
    castConventions: brief?.castConventions ?? animeStoryDefaults.castConventions,
    characterDesign: brief?.characterDesign ?? animeStoryDefaults.characterDesign,
  };
}

export function styleFromSeed(seed: Project['styleSeed']): BibleStyle {
  return seed.mode === 'anime' ? { ...seed, brief: { ...animeBrief, ...animeStoryDefaults } } : { ...seed };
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
