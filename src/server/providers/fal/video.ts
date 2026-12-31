import type {
  CostEstimate,
  GenerationProvider,
  GenerationRequest,
  GenerationResult,
  GenerationStatus,
  SubmittedGeneration,
} from '../types.js';
import type { createAssetStorage } from '../../assets/storage.js';
import { assertFalContentAllowed, falCall, getFalClient } from './client.js';
import { collectMediaOutput, downloadFalVideo, downloadH3Video, FalMediaContentError, uploadTrustedAsset } from './media.js';
import { falMediaProfile } from './profiles.js';
import { characterAnchors, distinctCastRule, framingLine, propDesign, propStateBlock, shortAnchor, shotComposition } from './subject-prompts.js';
import { propFramingAt, propOnScreen } from '../../../shared/prop-frame.js';

type Storage = ReturnType<typeof createAssetStorage>;
type ClipRequest = Extract<GenerationRequest, { kind: 'clip' }>;
type QueueResult = { data?: { video?: { url?: string }; seed?: number } };

function clipRequest(request: GenerationRequest): ClipRequest {
  if (request.kind !== 'clip') throw new Error(`fal clip provider does not support ${request.kind}`);
  const seconds = request.input.durationSeconds;
  if (!Number.isInteger(seconds) || seconds < 2 || seconds > 5) throw new Error('clip durationSeconds must be an integer from 2 through 5');
  return request;
}

// Wan 2.7 documents 5,000 characters; H3 takes up to 50,000. Use the lower ceiling for both.
const MAX_CLIP_PROMPT = 5_000;
// A whole bible look fits (a prop's spool and tail come late in its text); a long one still leaves room for the rest of the roster.
const SUBJECT_MAX = 480;

export function motionPrompt({ shot, durationSeconds, mediaProfile, subjects, end }: Pick<ClipRequest['input'], 'shot' | 'durationSeconds' | 'mediaProfile' | 'subjects' | 'end'>): string {
  // with an end keyframe the clip must arrive at the written end state, which that image shows
  const action = `Action: ${shot.action}${end ? `\nEnd frame: ${end.endState}` : ''}`;
  const constraints = [
    `Animate the keyframe as one continuous ${durationSeconds}-second vertical shot. Only the approved action takes place; use the camera/motion line to guide how it is filmed or performed, not to add another action. Keep motion slow. Keep the camera locked unless the camera/motion line or the action explicitly calls for a camera move.`,
    'No new people or objects enter the frame.',
    shotComposition(shot),
    ...(shot.castSlugs.length >= 2 ? [distinctCastRule] : []),
    propStateBlock(shot, 'clip', subjects?.props),
    'Preserve the keyframe composition, identities, wardrobe, and prop shapes. No extra limbs, morphing, cuts, text, or audio.',
    ...(mediaProfile === 'anime' ? ['Keep clean line art and flat cel shading stable.'] : []),
  ].filter(Boolean).join(' ');

  // the roster names what the clip shows: the cast, and each tagged prop unless its state keeps it out of frame
  const props = new Map(subjects?.props.map((prop) => [prop.slug, prop]));
  const shownProps = (shot.propSlugs ?? []).filter((slug) => propOnScreen(shot, props.get(slug) ?? { slug, name: slug }, 'clip'));
  const slugs = [...new Set([...shot.castSlugs, ...shownProps])];
  const cameraMotion = 'Camera/motion: ';
  const inFrame = 'In frame (cast and props): ';
  const separator = '; ';
  const rosterOverhead = slugs.length ? inFrame.length + separator.length * (slugs.length - 1) + 1 : 0;
  const detailBudget = MAX_CLIP_PROMPT - Array.from(action).length - Array.from(constraints).length - cameraMotion.length - 2 - rosterOverhead;
  // Leave room for each anchor's name (up to 40 characters) and some detail.
  const motion = shortAnchor(shot.motionPrompt, detailBudget - 45 * slugs.length);
  const opening = `${action}\n${cameraMotion}${motion}`;
  if (!slugs.length) return `${opening}\n${constraints}`;

  const perSubject = Math.min(SUBJECT_MAX, Math.floor((detailBudget - Array.from(motion).length) / slugs.length));
  const characters = new Map(subjects?.characters.map((character) => [character.slug, character]));
  const anchors = slugs.map((slug) => {
    const character = characters.get(slug);
    const prop = props.get(slug);
    const name = shortAnchor(character?.name ?? prop?.name ?? slug, Math.min(40, perSubject));
    // a prop partly in frame is listed as cut off by the frame edge, not by its whole design
    const partMoment = prop && propFramingAt(shot, prop, 'clip').kind === 'part' ? (['opening', 'closing'] as const).find((moment) => propFramingAt(shot, prop, moment).kind === 'part') : undefined;
    const part = prop && partMoment ? framingLine(shot, prop, partMoment) : '';
    const detail = character ? characterAnchors(character, perSubject - Array.from(name).length - 3) : part || propDesign(prop, shot);
    return detail ? `${name} (${shortAnchor(detail, perSubject - Array.from(name).length - 3)})` : name;
  });
  return `${opening}\n${inFrame}${anchors.join(separator)}\n${constraints}`;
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
    const { end } = clip.input;
    const endImageUrl = end ? await uploadTrustedAsset(this.storage, end.assetId, end.localPath) : undefined;
    const route = falMediaProfile(clip.input.mediaProfile).clip;
    // both clip models take a last frame at the same per-second price
    const params = {
      ...route.params(clip.input.durationSeconds),
      image_url: imageUrl,
      ...(endImageUrl ? { end_image_url: endImageUrl } : {}),
      prompt: motionPrompt(clip.input),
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
    assertFalContentAllowed(value.error ?? value);
    if ((state === 'COMPLETED' && value.error) || state === 'FAILED' || state === 'ERROR') return { state: 'failed', error: typeof value.error === 'string' ? value.error : JSON.stringify(value.error) };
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
        ? await downloadH3Video(sourceUrl, durationSeconds)
        : await downloadFalVideo(sourceUrl, { durationSeconds });
      return { kind: 'clip', file, ...meta, media: { ...media, deliveredDurationSeconds: file.durationSeconds }, sourceUrl };
    });
  }
}
