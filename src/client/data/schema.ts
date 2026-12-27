// shortcut: these types mirror src/shared/schema from PR #2 (slice 1) until it lands on dev; then re-export from src/shared and delete the copies.
// Only the shapes the story and cast screens read are mirrored.

export type DocumentKind = 'bible' | 'script' | 'shot_list';
export type DocumentStatus = 'draft' | 'approved' | 'stale';

export type BibleInput = {
  premise: string;
  genre: string;
  tropes: string[];
  visualRules: { aspect: '9:16'; palette: string[]; lensLighting: string[] };
  characters: { slug: string; name: string; role: string; description: string; wardrobe: string; identityRules: string[] }[];
  relationships: string[];
  locations: { slug: string; name: string; description: string }[];
  promises: string[];
  continuityNotes: string[];
};

export type ScriptInput = {
  title: string;
  targetSeconds: number;
  hook: { text: string; tag: string };
  beats: { visual: string; dialogue?: string; caption?: string }[];
  cliffhanger: { text: string; tag: string };
};

export type ShotListInput = {
  shots: {
    ordinal: number;
    durationSeconds: number;
    castSlugs: string[];
    locationSlug: string;
    framing: string;
    action: string;
    dialogue?: string;
    subtitle?: string;
    continuityNotes: string;
    imagePrompt: string;
    motionPrompt: string;
  }[];
};

type DocumentBase = { id: string; projectId: string; version: number; status: DocumentStatus; sourceDocumentId: string | null; createdAt: string; updatedAt: string };
export type Document =
  | (DocumentBase & { kind: 'bible'; content: BibleInput })
  | (DocumentBase & { kind: 'script'; content: ScriptInput })
  | (DocumentBase & { kind: 'shot_list'; content: ShotListInput });

export type Character = { id: string; projectId: string; slug: string; name: string; description: unknown; approvedAssetId: string | null; createdAt: string; updatedAt: string };

export type Asset = {
  id: string;
  projectId: string;
  characterId: string | null;
  shotId: string | null;
  kind: 'character_ref' | 'keyframe' | 'clip' | 'episode' | 'subtitle';
  version: number;
  provider: string;
  model: string | null;
  costUsdMicros: number;
  createdAt: string;
};
