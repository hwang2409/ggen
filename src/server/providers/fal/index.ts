import type { createAssetStorage } from '../../assets/storage.js';
import { NewProject, type BibleInput, type ScriptInput, type ShotListInput } from '../../../shared/schema/index.js';
import type {
  CostEstimate,
  GenerationProvider,
  GenerationRequest,
  GenerationResult,
  GenerationStatus,
  SubmittedGeneration,
} from '../types.js';
import { FalImageProvider } from './images.js';
import { FAL_LLM_INPUT_USD_MICROS_PER_TOKEN, FalLlmProvider } from './llm.js';
import { FalClipProvider } from './video.js';

type Storage = ReturnType<typeof createAssetStorage>;
type Children = { llm: GenerationProvider; image: GenerationProvider; clip: GenerationProvider };

export class FalProvider implements GenerationProvider {
  readonly name = 'fal' as const;
  private readonly children: Children;

  constructor(storage: Storage, children?: Children) {
    this.children = children ?? {
      llm: new FalLlmProvider(),
      image: new FalImageProvider(storage),
      clip: new FalClipProvider(storage),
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
    if (request.kind === 'bible' || request.kind === 'script' || request.kind === 'shotList' || request.kind === 'captions') return this.children.llm;
    if (request.kind === 'characterReference' || request.kind === 'keyframe') return this.children.image;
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

type FirstPassInput = { targetSeconds: number; castCount: number; maxShots: number };
type FalEstimator = Pick<GenerationProvider, 'estimate'>;

const bibleFixture = (): BibleInput => ({
  premise: 'concept estimate', genre: 'drama', tropes: [],
  visualRules: { aspect: '9:16', palette: ['neutral'], lensLighting: ['soft'] },
  characters: [{ slug: 'lead', name: 'lead', role: 'lead', description: 'lead', wardrobe: 'wardrobe', identityRules: ['identity'] }],
  props: [],
  relationships: [], locations: [{ slug: 'place', name: 'place', description: 'place' }], promises: [], continuityNotes: [],
});

type WritingInput = {
  logline: string;
  targetSeconds: number;
  bible?: BibleInput;
  script?: ScriptInput;
  includeBible?: boolean;
  /** Extra input tokens billed on the script call (e.g. series memory once wired); defaults to 0. */
  extraScriptInputTokens?: number;
};

type WritingByKind = { bible?: number; script: number; shot_list: number };

/** The writing calls of one episode: optional series guide, script, shot list; priced from real documents when they exist. */
function writingRequests({ logline, targetSeconds, bible = bibleFixture(), script, includeBible = true }: WritingInput): GenerationRequest[] {
  script ??= { title: 'concept estimate', targetSeconds, hook: { text: 'hook', tag: 'hook' }, beats: [{ visual: 'visual' }], cliffhanger: { text: 'cliffhanger', tag: 'cliffhanger' } };
  return [
    ...(includeBible ? [{ kind: 'bible' as const, input: { logline, targetSeconds } }] : []),
    { kind: 'script', input: { bible, targetSeconds } },
    { kind: 'shotList', input: { bible, script, targetSeconds } },
  ];
}

/** Most a paid writing pass (optional series guide, script, shot list) reserves for one episode of this project. Read-only; calls nothing. */
export function estimateFalWritingPass(
  provider: FalEstimator,
  input: WritingInput,
): { usdMicros: number; model: string; byKind: WritingByKind } {
  const { includeBible = true, extraScriptInputTokens = 0 } = input;
  const estimates = writingRequests({ ...input, includeBible }).map((request) => provider.estimate(request));
  const bible = includeBible ? estimates[0] : undefined;
  const script = estimates[includeBible ? 1 : 0];
  const shotList = estimates[includeBible ? 2 : 1];
  const extraMicros = extraScriptInputTokens > 0 ? Math.ceil(extraScriptInputTokens * FAL_LLM_INPUT_USD_MICROS_PER_TOKEN) : 0;
  const scriptUsdMicros = script.usdMicros + extraMicros;
  const byKind: WritingByKind = {
    ...(bible ? { bible: bible.usdMicros } : {}),
    script: scriptUsdMicros,
    shot_list: shotList.usdMicros,
  };
  return {
    usdMicros: (bible?.usdMicros ?? 0) + scriptUsdMicros + shotList.usdMicros,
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
  ];
  return requests.reduce((sum, request) => sum + provider.estimate(request).usdMicros, 0);
}
