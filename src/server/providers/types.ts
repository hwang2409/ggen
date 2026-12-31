import { z } from 'zod';
import type { BibleStyle } from '../../shared/style.js';
import type { CaptionLine } from '../../shared/captions.js';
import type { BibleCharacter, BibleInput, BibleProp, ScriptInput, SeriesMemory, ShotListInput } from '../../shared/schema/index.js';
import type { DriftCheckOutput, WardrobeCheckOutput } from '../pipeline/drift-check.js';

export class ProviderTerminalError extends Error {
  constructor(
    message: string,
    public readonly confirmedNoCharge: boolean,
    public readonly code?: 'content_rejected',
  ) {
    super(message);
    this.name = 'ProviderTerminalError';
  }
}

export type LlmUsage = {
  costUsd: number;
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
  reasoningTokens?: number;
  cachedPromptTokens?: number;
  cacheWriteTokens?: number;
};

export type OutputErrorKind = 'malformed' | 'truncated';

export class GenerationOutputError extends Error {
  constructor(
    public readonly actualUsdMicros: number,
    public readonly providerRequestId: string,
    public readonly model: string,
    public readonly repair?: { invalidOutput: string; issues: string[]; repairAllowed: boolean },
    public readonly usage?: LlmUsage,
    public readonly outputErrorKind: OutputErrorKind = 'malformed',
    public readonly media?: MediaDelivery & { seed?: number },
  ) {
    super(outputErrorKind === 'truncated' ? 'generation output was cut off at the token limit' : 'generation output was invalid');
    this.name = 'GenerationOutputError';
  }
}

export class WritingRepairNeededError extends Error {
  constructor() {
    super('The retry returned invalid JSON. Run a separately priced schema repair to recover this draft.');
  }
}

export const MediaProfileSchema = z.enum(['photoreal', 'anime']);
export type MediaProfile = z.infer<typeof MediaProfileSchema>;

export type MediaSubmission = {
  endpoint: string;
  params: Record<string, unknown>;
  billing: { unit: string; units: number; usdMicros: number };
};

export type MediaDelivery = MediaSubmission & { deliveredDurationSeconds?: number };

export type CharacterReferenceInput = { mediaProfile?: MediaProfile } & (
  // `props`: the bible props, whose held mentions the reference leaves out of the character's identity rules
  | { character: BibleCharacter; props?: Array<Pick<BibleProp, 'slug' | 'name'>>; visualRules: BibleInput['visualRules']; seed?: number }
  | { prop: BibleProp; visualRules: BibleInput['visualRules']; seed?: number });

/** The approved current reference picture of one cast member in a shot: what the wardrobe check compares a clip with. */
export type CastReference = { slug: string; assetId: string; localPath: string };

/** An edit of one keyframe version, sent as the first input image, by an instruction written from its check's findings. */
export type KeyframeFix = { source: { assetId: string; localPath: string; version: number }; instruction: string };

export type SeriesContext = {
  episodeNumber: number;
  memory: SeriesMemory;
};

export type GenerationRequest =
  | { kind: 'bible'; input: { logline: string; genre?: string; tropes?: string[]; targetSeconds: number; style?: BibleStyle; resolveStyle?: boolean; styleOnly?: BibleInput; afterTruncation?: true; repair?: { invalidOutput: string; issues: string[] } } }
  | {
      kind: 'script';
      input: { bible: BibleInput; targetSeconds: number; series?: SeriesContext; afterTruncation?: true; repair?: { invalidOutput: string; issues: string[] } };
    }
  | {
      kind: 'shotList';
      input: { bible: BibleInput; script: ScriptInput; targetSeconds: number; series?: SeriesContext; afterTruncation?: true; repair?: { invalidOutput: string; issues: string[] } };
    }
  | {
      kind: 'captions';
      input: {
        scriptDocumentId: string;
        shotListDocumentId: string;
        script: ScriptInput;
        shots: Array<{ id: string; ordinal: number; durationSeconds: number; content: ShotListInput['shots'][number] }>;
      };
    }
  | { kind: 'neutralAppearance'; input: Pick<BibleProp, 'name' | 'description'> }
  | {
      kind: 'characterReference';
      input: CharacterReferenceInput;
    }
  | {
      kind: 'keyframe';
      input: {
        shot: ShotListInput['shots'][number];
        mediaProfile?: MediaProfile;
        referenceAssets: Array<{ assetId: string; localPath: string }>;
        visualRules: BibleInput['visualRules'];
        subjects?: Pick<BibleInput, 'characters' | 'props'>;
        // the actions of the episode's later shots, in order: only the drift check reads them
        later?: string[];
        seed?: number;
        // An end keyframe: the same shot at its last moment, edited from the approved start keyframe (the first input image).
        end?: { start: { assetId: string; localPath: string }; endState: string };
        // A fix of a keyframe the check found different: version `source.version` (the first input image), edited by `instruction`.
        fix?: KeyframeFix;
      };
    }
  | {
      kind: 'clip';
      input: {
        mediaProfile?: MediaProfile;
        shot: ShotListInput['shots'][number];
        keyframe: { assetId: string; localPath: string };
        durationSeconds: number;
        visualRules?: BibleInput['visualRules'];
        subjects?: Pick<BibleInput, 'characters' | 'props'>;
        later?: string[];
        // the approved end keyframe the clip must end on, and the end state it shows
        end?: { assetId: string; localPath: string; endState: string };
        // only the wardrobe check reads them; absent on clips planned before it
        castReferences?: CastReference[];
      };
    }
  | {
      // One vision call: the published keyframe, judged as the start of the written action; with `end`, an end frame
      // judged as the shot's closing moment beside the approved start frame it was edited from.
      kind: 'keyframeCheck';
      input: {
        shot: ShotListInput['shots'][number];
        subjects?: Pick<BibleInput, 'characters' | 'props'>;
        // what the episode's later shots make happen: none of it may show yet
        later?: string[];
        keyframe: { assetId: string; localPath: string };
        end?: { start: { assetId: string; localPath: string }; endState: string };
      };
    }
  | {
      // One vision call: the approved keyframe beside three frames of the published clip.
      kind: 'clipCheck';
      input: {
        shot: ShotListInput['shots'][number];
        subjects?: Pick<BibleInput, 'characters' | 'props'>;
        later?: string[];
        keyframe: { assetId: string; localPath: string };
        // the published clip asset, already fitted to the shot length
        clip: { assetId: string; localPath: string };
        castReferences?: CastReference[];
      };
    }
  | {
      // One vision call after a clip check: each cast member's approved reference beside the clip's first and last frames.
      kind: 'wardrobeCheck';
      input: {
        shot: ShotListInput['shots'][number];
        subjects?: Pick<BibleInput, 'characters' | 'props'>;
        references: CastReference[];
        clip: { assetId: string; localPath: string };
      };
    };

export type GenerationKind = GenerationRequest['kind'];
/** The ledger's name for a call: the request kind, except an end keyframe, which is its own call though it is a keyframe request. */
export type SpendOperation = GenerationKind | 'end_keyframe';
export const spendOperation = (request: GenerationRequest): SpendOperation => (request.kind === 'keyframe' && request.input.end ? 'end_keyframe'
  // the wardrobe call is part of its clip check in the ledger
  : request.kind === 'wardrobeCheck' ? 'clipCheck' : request.kind);

export type CostEstimate = {
  usdMicros: number;
  model: string;
  operation: SpendOperation;
  repair: boolean;
};

export type SubmittedGeneration = {
  provider: 'mock' | 'fal';
  requestId: string;
  kind: GenerationKind;
  reservationId: string;
  request: GenerationRequest;
  maxCompletionTokens?: number;
  media?: MediaSubmission;
};

export type GenerationStatus = {
  state: 'queued' | 'running' | 'completed' | 'failed';
  progress?: number;
  logs?: string[];
  error?: string;
  confirmedNoCharge?: boolean;
};

export type ResultMeta = {
  actualUsdMicros: number;
  model: string;
  providerRequestId: string;
  seed?: number;
  sourceUrl?: string;
  media?: MediaDelivery;
  usage?: LlmUsage;
};

type DocumentResult =
  | ({ kind: 'bible'; content: BibleInput } & ResultMeta)
  | ({ kind: 'script'; content: ScriptInput } & ResultMeta)
  | ({ kind: 'shotList'; content: ShotListInput } & ResultMeta);

export type MediaFile = {
  path: string;
  mime: 'image/png' | 'video/mp4';
  width: number;
  height: number;
  durationSeconds?: number;
};

type CaptionResult = { kind: 'captions'; captions: CaptionLine[] } & ResultMeta;

type MediaResult = {
  kind: 'characterReference' | 'keyframe' | 'clip';
  file: MediaFile;
} & ResultMeta;

export type GenerationResult = DocumentResult | CaptionResult | MediaResult | ({ kind: 'neutralAppearance'; neutralAppearance: string } & ResultMeta)
  | ({ kind: 'keyframeCheck' | 'clipCheck'; check: DriftCheckOutput } & ResultMeta)
  | ({ kind: 'wardrobeCheck'; wardrobe: WardrobeCheckOutput } & ResultMeta);

export interface GenerationProvider {
  readonly name: 'mock' | 'fal';
  estimate(request: GenerationRequest): CostEstimate;
  submit(request: GenerationRequest, options: { reservationId: string }): Promise<SubmittedGeneration>;
  poll(submitted: SubmittedGeneration): Promise<GenerationStatus>;
  collect(submitted: SubmittedGeneration, status: GenerationStatus): Promise<GenerationResult>;
}

// Media files are returned as local paths. The pipeline registers them through asset storage.
