import { Character as CharacterSchema, Shot as ShotSchema } from '../../shared/schema/index.js';
import type { BibleInput, ScriptInput, ShotListInput } from '../../shared/schema/index.js';
import type { z } from 'zod';

type Character = z.infer<typeof CharacterSchema>;
type Shot = z.infer<typeof ShotSchema>;

export type GenerationRequest =
  | { kind: 'bible'; input: { logline: string; genre?: string; tropes?: string[]; targetSeconds: number } }
  | { kind: 'script'; input: { bible: BibleInput } }
  | { kind: 'shotList'; input: { bible: BibleInput; script: ScriptInput } }
  | {
      kind: 'characterReference';
      input: { character: Character; visualRules: BibleInput['visualRules']; seed?: number };
    }
  | {
      kind: 'keyframe';
      input: {
        shot: Shot;
        referenceAssets: Array<{ assetId: string; localPath: string }>;
        visualRules: BibleInput['visualRules'];
        seed?: number;
      };
    }
  | {
      kind: 'clip';
      input: { shot: Shot; keyframe: { assetId: string; localPath: string }; durationSeconds: number };
    };

export type GenerationKind = GenerationRequest['kind'];

export type CostEstimate = {
  usdMicros: number;
  model: string;
  operation: GenerationKind;
};

export type SubmittedGeneration = {
  provider: 'mock' | 'fal';
  requestId: string;
  kind: GenerationKind;
  reservationId: string;
};

export type GenerationStatus = {
  state: 'queued' | 'running' | 'completed' | 'failed';
  progress?: number;
  logs?: string[];
  error?: string;
};

export type ResultMeta = {
  actualUsdMicros: number;
  model: string;
  providerRequestId: string;
  seed?: number;
  sourceUrl?: string;
};

type DocumentResult =
  | ({ kind: 'bible'; content: BibleInput } & ResultMeta)
  | ({ kind: 'script'; content: ScriptInput } & ResultMeta)
  | ({ kind: 'shotList'; content: ShotListInput } & ResultMeta);

type MediaFile = {
  path: string;
  mime: 'image/png' | 'video/mp4';
  width: number;
  height: number;
  durationSeconds?: number;
};

type MediaResult = {
  kind: 'characterReference' | 'keyframe' | 'clip';
  file: MediaFile;
} & ResultMeta;

export type GenerationResult = DocumentResult | MediaResult;

export interface GenerationProvider {
  readonly name: 'mock' | 'fal';
  estimate(request: GenerationRequest): CostEstimate;
  submit(request: GenerationRequest, options: { reservationId: string }): Promise<SubmittedGeneration>;
  poll(submitted: SubmittedGeneration): Promise<GenerationStatus>;
  collect(submitted: SubmittedGeneration, status: GenerationStatus): Promise<GenerationResult>;
}

// Media files are returned as local paths. The pipeline registers them through asset storage.
