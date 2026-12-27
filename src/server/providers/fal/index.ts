import type { createAssetStorage } from '../../assets/storage.js';
import type {
  CostEstimate,
  GenerationProvider,
  GenerationRequest,
  GenerationResult,
  GenerationStatus,
  SubmittedGeneration,
} from '../types.js';
import { FalImageProvider } from './images.js';
import { FalLlmProvider } from './llm.js';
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
    if (request.kind === 'bible' || request.kind === 'script' || request.kind === 'shotList') return this.children.llm;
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
