import type { createAssetStorage } from '../../assets/storage.js';
import { CAST_REFERENCES_MAX, NewProject, type BibleInput, type ScriptInput, type ShotListInput } from '../../../shared/schema/index.js';
import type {
  CostEstimate,
  GenerationProvider,
  GenerationRequest,
  GenerationResult,
  GenerationStatus,
  SeriesContext,
  SubmittedGeneration,
} from '../types.js';
import { FalImageProvider } from './images.js';
import { FalLlmProvider } from './llm.js';
import { FalClipProvider } from './video.js';
import { FalVisionProvider } from './vision.js';
import { LATER_ACTION_MAX } from '../../pipeline/drift-check.js';

type Storage = ReturnType<typeof createAssetStorage>;
type Children = { llm: GenerationProvider; image: GenerationProvider; clip: GenerationProvider; vision: GenerationProvider };

export class FalProvider implements GenerationProvider {
  readonly name = 'fal' as const;
  private readonly children: Children;

  constructor(storage: Storage, children?: Children) {
    this.children = children ?? {
      llm: new FalLlmProvider(),
      image: new FalImageProvider(storage),
      clip: new FalClipProvider(storage),
      vision: new FalVisionProvider(),
    };
  }

  estimate(request: GenerationRequest): CostEstimate {
    return this.child(request).estimate(request);
  }

  submit(request: GenerationRequest, options: { reservationId: string }): Promise<SubmittedGeneration> {
    return this.child(request).submit(request, options);
  }

  poll(submitted: SubmittedGeneration): Promise<GenerationStatus> {
    return this.childForSubmission(submitted).poll(submitted);
  }

  collect(submitted: SubmittedGeneration, status: GenerationStatus): Promise<GenerationResult> {
    return this.childForSubmission(submitted).collect(submitted, status);
  }

  private child(request: GenerationRequest): GenerationProvider {
    if (request.kind === 'bible' || request.kind === 'script' || request.kind === 'shotList' || request.kind === 'captions' || request.kind === 'neutralAppearance') return this.children.llm;
    if (request.kind === 'characterReference' || request.kind === 'keyframe') return this.children.image;
    if (request.kind === 'clipCheck' || request.kind === 'keyframeCheck' || request.kind === 'wardrobeCheck') return this.children.vision;
    return this.children.clip;
  }

  private childForSubmission(submitted: SubmittedGeneration): GenerationProvider {
    if (submitted.provider !== 'fal') throw new Error('FalProvider cannot resume a non-fal submission');
    if (submitted.kind !== submitted.request.kind) throw new Error('submitted generation kind does not match its request');
    return this.child(submitted.request);
  }
}

export { FalClipProvider } from './video.js';
export { FalImageProvider } from './images.js';
export { FalLlmProvider } from './llm.js';
export { FalVisionProvider } from './vision.js';

type FirstPassInput = { targetSeconds: number; castCount: number; maxShots: number };
type FalEstimator = Pick<GenerationProvider, 'estimate'>;

const bibleFixture = (): BibleInput => ({
  premise: 'concept estimate', genre: 'drama', tropes: [],
  visualRules: { aspect: '9:16', palette: ['neutral'], lensLighting: ['soft'] },
  characters: [{ slug: 'lead', name: 'lead', role: 'lead', description: 'lead', wardrobe: 'wardrobe', identityRules: ['identity'] }],
  props: [],
  relationships: [], locations: [{ slug: 'place', name: 'place', description: 'place' }], promises: [], continuityNotes: [],
});

const checkShotFixture = {
  ordinal: 1, durationSeconds: 2, castSlugs: ['lead'], locationSlug: 'place', framing: 'medium shot',
  action: 'concept estimate', continuityNotes: 'same', imagePrompt: 'estimate', motionPrompt: 'estimate', propSlugs: [],
} satisfies ShotListInput['shots'][number];
const laterFixture = (count: number) => Array.from({ length: count }, () => 'x'.repeat(LATER_ACTION_MAX));

type WritingInput = {
  logline: string;
  targetSeconds: number;
  bible?: BibleInput;
  script?: ScriptInput;
  includeBible?: boolean;
  series?: SeriesContext;
};

type WritingByKind = { bible?: number; script: number; shot_list: number };

/** The writing calls of one episode: optional series guide, script, shot list; priced from real documents when they exist. */
function writingRequests({ logline, targetSeconds, bible = bibleFixture(), script, includeBible = true, series }: WritingInput): GenerationRequest[] {
  script ??= { title: 'concept estimate', targetSeconds, hook: { text: 'hook', tag: 'hook' }, beats: [{ visual: 'visual' }], cliffhanger: { text: 'cliffhanger', tag: 'cliffhanger' } };
  return [
    ...(includeBible ? [{ kind: 'bible' as const, input: { logline, targetSeconds } }] : []),
    { kind: 'script', input: { bible, targetSeconds, ...(series ? { series } : {}) } },
    { kind: 'shotList', input: { bible, script, targetSeconds, ...(series ? { series } : {}) } },
  ];
}

/** Most a paid writing pass (optional series guide, script, shot list) reserves for one episode of this project. Read-only; calls nothing. */
export function estimateFalWritingPass(
  provider: FalEstimator,
  input: WritingInput,
): { usdMicros: number; model: string; byKind: WritingByKind } {
  const { includeBible = true } = input;
  const estimates = writingRequests({ ...input, includeBible }).map((request) => provider.estimate(request));
  const bible = includeBible ? estimates[0] : undefined;
  const script = estimates[includeBible ? 1 : 0];
  const shotList = estimates[includeBible ? 2 : 1];
  const byKind: WritingByKind = {
    ...(bible ? { bible: bible.usdMicros } : {}),
    script: script.usdMicros,
    shot_list: shotList.usdMicros,
  };
  return {
    usdMicros: (bible?.usdMicros ?? 0) + script.usdMicros + shotList.usdMicros,
    model: bible?.model ?? script.model,
    byKind,
  };
}

export function estimateFalConceptFirstPass(provider: FalEstimator, { targetSeconds, castCount, maxShots }: FirstPassInput): number {
  const bible = bibleFixture();
  const mediaProfile = NewProject.shape.visualStyle.parse(undefined);
  const requests: GenerationRequest[] = [
    ...writingRequests({ logline: 'concept estimate', targetSeconds, bible }),
    ...Array.from({ length: castCount }, () => ({ kind: 'characterReference', input: { mediaProfile, character: bible.characters[0], visualRules: bible.visualRules } } as GenerationRequest)),
    ...Array.from({ length: maxShots }, () => ({ kind: 'keyframe', input: { mediaProfile, shot: { castSlugs: ['lead'] } as ShotListInput['shots'][number], referenceAssets: [{ assetId: 'estimate', localPath: 'estimate' }], visualRules: bible.visualRules } } as GenerationRequest)),
    ...Array.from({ length: maxShots }, (_, index) => ({ kind: 'clip', input: { mediaProfile, shot: {} as ShotListInput['shots'][number], keyframe: { assetId: 'estimate', localPath: 'estimate' }, durationSeconds: Math.floor(targetSeconds / maxShots) + (index < targetSeconds % maxShots ? 1 : 0) } } as GenerationRequest)),
    // every paid clip and every paid shot keyframe is checked once in the same job
    // shot n's checks also read the actions of the shots after it, each at its longest
    ...Array.from({ length: maxShots }, (_, index) => ({ kind: 'clipCheck', input: { shot: checkShotFixture, subjects: { characters: bible.characters, props: [] }, later: laterFixture(maxShots - 1 - index), keyframe: { assetId: 'estimate', localPath: 'estimate' }, clip: { assetId: 'estimate', localPath: 'estimate' } } } as GenerationRequest)),
    ...Array.from({ length: maxShots }, (_, index) => ({ kind: 'keyframeCheck', input: { shot: checkShotFixture, subjects: { characters: bible.characters, props: [] }, later: laterFixture(maxShots - 1 - index), keyframe: { assetId: 'estimate', localPath: 'estimate' } } } as GenerationRequest)),
    // and every clip with cast is checked for wardrobe drift, at most four references each
    ...(castCount > 0 ? Array.from({ length: maxShots }, () => ({ kind: 'wardrobeCheck', input: {
      shot: checkShotFixture, subjects: { characters: bible.characters, props: [] }, clip: { assetId: 'estimate', localPath: 'estimate' },
      references: Array.from({ length: Math.min(castCount, CAST_REFERENCES_MAX) }, (_, index) => ({ slug: `cast-${index}`, assetId: 'estimate', localPath: 'estimate' })),
    } } as GenerationRequest)) : []),
  ];
  return requests.reduce((sum, request) => sum + provider.estimate(request).usdMicros, 0);
}
