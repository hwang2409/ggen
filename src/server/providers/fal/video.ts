import { effectiveStyle } from '../../../shared/style.js';
import type { BibleInput, ShotListInput } from '../../../shared/schema/index.js';
import type {
  CostEstimate,
  GenerationProvider,
  GenerationRequest,
  GenerationResult,
  GenerationStatus,
  SubmittedGeneration,
} from '../types.js';
import type { createAssetStorage } from '../../assets/storage.js';
import { falCall, getFalClient } from './client.js';
import { collectMediaOutput, downloadFalVideo, downloadTurboVideo, FalMediaContentError, uploadTrustedAsset } from './media.js';
import { falMediaProfile } from './profiles.js';

type Storage = ReturnType<typeof createAssetStorage>;
type ClipRequest = Extract<GenerationRequest, { kind: 'clip' }>;
type QueueResult = { data?: { video?: { url?: string }; seed?: number } };

function clipRequest(request: GenerationRequest): ClipRequest {
  if (request.kind !== 'clip') throw new Error(`fal clip provider does not support ${request.kind}`);
  const seconds = request.input.durationSeconds;
  if (!Number.isInteger(seconds) || seconds < 2 || seconds > 5) throw new Error('clip durationSeconds must be an integer from 2 through 5');
  return request;
}

export function motionPrompt(shot: ShotListInput['shots'][number], durationSeconds: number, visualRules?: BibleInput['visualRules']): string {
  if (visualRules && effectiveStyle(visualRules).mode === 'anime') {
    return `Animate this keyframe for ${durationSeconds} seconds. Make one small movement early, then hold: ${shot.motionPrompt}. Keep the subject, wardrobe, props, background, and composition unchanged. Keep clean line art and flat cel shading stable; no morphing, cuts, text, or audio.`;
  }
  return `Animate the supplied keyframe as one continuous ${durationSeconds}-second shot. Preserve the exact composition, character identity, facial geometry, wardrobe, props, location, lighting, and 9:16 framing. Subject motion only: ${shot.motionPrompt}. Camera motion: locked off or one subtle move. Keep motion slow, physically plausible, and low amplitude. Maintain eyelines and screen direction. End in a stable clean pose for editing. No cut, transition, new person, face change, wardrobe change, object morph, location change, camera whip, zoom jump, text, subtitle, logo, lip-sync, speech, music, or audio.`;
}

function requestId(value: unknown): string {
  const id = (value as { request_id?: string }).request_id;
  if (!id) throw new Error('fal did not return a request id');
  return id;
}

export class FalClipProvider implements GenerationProvider {
  readonly name = 'fal' as const;

  constructor(private readonly storage: Storage) {}

  estimate(request: GenerationRequest): CostEstimate {
    const clip = clipRequest(request);
    const route = falMediaProfile(clip.input.mediaProfile).clip;
    return {
      usdMicros: route.billing(clip.input.durationSeconds).usdMicros,
      model: route.endpoint,
      operation: 'clip',
      repair: false,
    };
  }

  async submit(request: GenerationRequest, options: { reservationId: string }): Promise<SubmittedGeneration> {
    if (!options.reservationId?.trim()) throw new Error('reservationId is required');
    const clip = clipRequest(request);
    const imageUrl = await uploadTrustedAsset(this.storage, clip.input.keyframe.assetId, clip.input.keyframe.localPath);
    const route = falMediaProfile(clip.input.mediaProfile).clip;
    const params = {
      ...route.params(clip.input.durationSeconds),
      image_url: imageUrl,
      prompt: motionPrompt(clip.input.shot, clip.input.durationSeconds, clip.input.visualRules),
    };
    const submitted = await falCall('submit', () => getFalClient().queue.submit(route.endpoint, { input: params as never }));
    return {
      provider: 'fal',
      requestId: requestId(submitted),
      kind: 'clip',
      reservationId: options.reservationId,
      request: clip,
      media: { endpoint: route.endpoint, params, billing: route.billing(clip.input.durationSeconds) },
    };
  }

  async poll(submitted: SubmittedGeneration): Promise<GenerationStatus> {
    if (submitted.provider !== 'fal' || submitted.request.kind !== 'clip') throw new Error('fal clip provider requires a fal clip submission');
    const endpoint = submitted.media?.endpoint ?? falMediaProfile(submitted.request.input.mediaProfile).clip.endpoint;
    const status = await falCall('status', () => getFalClient().queue.status(endpoint, { requestId: submitted.requestId, logs: true }));
    const value = status as { status?: string; error?: unknown; logs?: Array<{ message?: string }> };
    const state = String(value.status ?? '').toUpperCase();
    if (state === 'COMPLETED' && value.error) return { state: 'failed', error: typeof value.error === 'string' ? value.error : JSON.stringify(value.error) };
    if (state === 'COMPLETED') return { state: 'completed', logs: value.logs?.map((entry) => entry.message ?? '') };
    return { state: state === 'IN_PROGRESS' ? 'running' : 'queued' };
  }

  async collect(submitted: SubmittedGeneration, status: GenerationStatus): Promise<GenerationResult> {
    if (submitted.provider !== 'fal' || submitted.request.kind !== 'clip') throw new Error('fal clip provider requires a fal clip submission');
    if (status.state !== 'completed') throw new Error(`cannot collect ${status.state} fal clip`);
    const { mediaProfile, durationSeconds } = submitted.request.input;
    const route = falMediaProfile(mediaProfile).clip;
    const media = submitted.media ?? { endpoint: route.endpoint, params: route.params(durationSeconds), billing: route.billing(durationSeconds) };
    const result = await falCall('result', () => getFalClient().queue.result(media.endpoint, { requestId: submitted.requestId })) as QueueResult;
    const data = result?.data ?? result as QueueResult['data'];
    const meta = { actualUsdMicros: media.billing.usdMicros, model: media.endpoint, providerRequestId: submitted.requestId, seed: data?.seed, media };
    return collectMediaOutput(meta, async () => {
      const sourceUrl = data?.video?.url;
      if (!sourceUrl) throw new FalMediaContentError('fal clip result has no video');
      const file = mediaProfile === 'anime'
        ? await downloadTurboVideo(sourceUrl, durationSeconds)
        : await downloadFalVideo(sourceUrl, { durationSeconds });
      return { kind: 'clip', file, ...meta, media: { ...media, deliveredDurationSeconds: file.durationSeconds }, sourceUrl };
    });
  }
}
