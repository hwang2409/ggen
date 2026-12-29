import { effectiveStyle } from '../../../shared/style.js';
import { referenceSlugs, type BibleInput, type BibleProp, type ShotListInput } from '../../../shared/schema/index.js';
import type { GenerationProvider, GenerationRequest, GenerationResult, GenerationStatus, CostEstimate, SubmittedGeneration } from '../types.js';
import { falCall, getFalClient } from './client.js';
import { downloadFalImage, trustedAssetPath, uploadTrustedAsset } from './media.js';
import type { createAssetStorage } from '../../assets/storage.js';

// One 720 × 1280 output (~0.92 MP) is in the 1K tier for both generation and editing.
// https://fal.ai/models/blackforestlabs/flux-3/klein/text-to-image/llms.txt#pricing
// https://fal.ai/models/blackforestlabs/flux-3/klein/edit-image/llms.txt#pricing
export const FAL_IMAGE_PRICES = {
  characterReference: 9_000,
  keyframe: 9_000,
} as const;
const MIN_ESTIMATE = 10_000;
const CHARACTER_MODEL = 'blackforestlabs/flux-3/klein/text-to-image';
const KEYFRAME_MODEL = 'blackforestlabs/flux-3/klein/edit-image';
const SIZE = { width: 720, height: 1280 } as const;

type FalImage = { url: string; content_type?: string; width?: number; height?: number };
type QueueResult = { data: { images: FalImage[]; seed?: number; has_nsfw_concepts?: boolean[]; prompt?: string } };

const list = (items: string[]) => items.join(', ');
function animeStyleBlock(style: ReturnType<typeof effectiveStyle>): string {
  const brief = style.brief!;
  return `Anime rendering style:\nLinework: ${brief.linework}\nShading: ${brief.shading}\nCharacter design: ${brief.characterDesign}\nFraming: ${brief.framing}\nPalette: ${list(style.palette)}. Never recolor established wardrobe or props.`;
}
export function characterPrompt(character: BibleInput['characters'][number], visualRules: BibleInput['visualRules']): string {
  const style = effectiveStyle(visualRules);
  if (style.mode === 'anime') {
    return `Canonical reference for the original character ${character.name}, ${character.role}. One person only. ${character.description}. Distinctive identity anchors: ${list(character.identityRules)}. Exact canonical wardrobe: ${character.wardrobe}. Neutral standing three-quarter pose with calm expression. Show the full head, hands, and wardrobe details. Vertical 9:16 with safe margins, neutral flat backdrop, no decorative border, text, logo, or collage.\n\n${animeStyleBlock(style)}`;
  }
  return `Canonical character reference for ${character.name}, ${character.role}. One person only. ${character.description}. Stable facial geometry and visible identity. Distinctive identity anchors: ${list(character.identityRules)}. Exact canonical wardrobe: ${character.wardrobe}. Neutral standing three-quarter portrait, hands visible, calm neutral expression, eye-level camera, uncluttered studio background, even soft key light, true-to-life skin texture, full head and clothing details visible. Vertical 9:16 composition, centered with safe margins, palette ${list(visualRules.palette)}, lens and lighting guidance ${list(visualRules.lensLighting)}. No text, logo, collage, duplicate person, costume variation, props covering the face, extreme expression, or dramatic motion.`;
}

export function propPrompt(prop: BibleProp, visualRules: BibleInput['visualRules']): string {
  const style = effectiveStyle(visualRules);
  if (style.mode === 'anime') {
    return `Canonical reference of the original prop ${prop.name}. ${prop.description}. One object only, isolated, centered, full object visible with its original markings. Vertical 9:16 with safe margins, neutral flat backdrop, no decorative border, hands, people, added text, logo, collage, or duplicates.\n\n${animeStyleBlock(style)}`;
  }
  return `Canonical product reference of ${prop.name}. ${prop.description}. One object only, isolated, centered, full object visible, markings legible, neutral seamless background, even soft light, vertical 9:16 composition with safe margins, palette ${list(visualRules.palette)}, lens and lighting guidance ${list(visualRules.lensLighting)}. No hands, no person, no added text, no logo, no collage, no duplicate object.`;
}

export function keyframePrompt(
  shot: ShotListInput['shots'][number],
  visualRules: BibleInput['visualRules'],
  referenceCount = referenceSlugs(shot).length,
  props: readonly BibleProp[] = [],
): string {
  const propSlugs = shot.propSlugs ?? [];
  const propsBySlug = new Map(props.map((prop) => [prop.slug, prop]));
  const refs = Array.from({ length: referenceCount }, (_, index) => {
    const castSlug = shot.castSlugs[index];
    if (castSlug) {
      return `- the ${ordinal(index + 1)} image is the canonical identity and wardrobe reference for ${castSlug}; preserve face geometry, age, skin, hair, body proportions, and exact wardrobe.`;
    }
    const propSlug = propSlugs[index - shot.castSlugs.length];
    if (propSlug) {
      const prop = propsBySlug.get(propSlug);
      const label = prop ? `${prop.name} (${prop.description})` : propSlug;
      return `- the ${ordinal(index + 1)} image is the canonical design reference for the ${label}; preserve shape, materials, colors, markings, and wear exactly. scale, angle, and lighting follow the target frame. if the shot direction describes this object differently, this reference wins.`;
    }
    return `- the ${ordinal(index + 1)} image is an additional approved visual reference; use it only for continuity and composition.`;
  }).join('\n');
  const style = effectiveStyle(visualRules);
  if (style.mode === 'anime') {
    return `Create one keyframe for a vertical 9:16 microdrama shot.\n\nReference binding:\n${refs}\nReferences fix identity and design, not pose, crop, or background.\n\nTarget frame: ${shot.framing}. ${shot.action}. Shot image direction: ${shot.imagePrompt}. Location: ${shot.locationSlug}. Continuity: ${shot.continuityNotes}. Preserve screen direction and eyelines. Single still frame, clear phone-readable silhouette, safe margins, no text, subtitles, logos, split screen, collage, or motion blur.\n\n${animeStyleBlock(style)}`;
  }
  return `Create one final cinematic keyframe for a vertical 9:16 microdrama shot.\n\nReference binding:\n${refs}\n\nTarget frame: ${shot.framing}. ${shot.action}. Shot image direction: ${shot.imagePrompt}. Location: ${shot.locationSlug}. Continuity: ${shot.continuityNotes}. Preserve screen direction and eyelines. Palette ${list(visualRules.palette)}; lens and lighting guidance ${list(visualRules.lensLighting)}. Single still frame, clear phone-readable silhouette, safe margins for 9:16, no camera-motion language, no text, subtitles, logos, split screen, collage, or motion blur.`;
}
function ordinal(index: number): string { return ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'][index - 1] ?? `${index}th`; }
function requestId(value: unknown): string { const id = (value as { request_id?: string }).request_id; if (!id) throw new Error('fal did not return a request id'); return id; }
function resultData(value: unknown): QueueResult['data'] { return (value as QueueResult).data ?? value as QueueResult['data']; }

type Storage = ReturnType<typeof createAssetStorage>;

export class FalImageProvider implements GenerationProvider {
  readonly name = 'fal' as const;
  constructor(private readonly storage: Storage) {}
  estimate(request: GenerationRequest): CostEstimate {
    if (request.kind !== 'characterReference' && request.kind !== 'keyframe') throw new Error(`fal image provider does not support ${request.kind}`);
    const operation = request.kind;
    return { usdMicros: Math.max(MIN_ESTIMATE, FAL_IMAGE_PRICES[operation]), model: operation === 'characterReference' ? CHARACTER_MODEL : KEYFRAME_MODEL, operation, repair: false };
  }

  async submit(request: GenerationRequest, options: { reservationId: string }): Promise<SubmittedGeneration> {
    if (!options.reservationId?.trim()) throw new Error('reservationId is required');
    if (request.kind !== 'characterReference' && request.kind !== 'keyframe') throw new Error(`fal image provider does not support ${request.kind}`);
    const fal = getFalClient();
    const endpoint = request.kind === 'characterReference' ? CHARACTER_MODEL : KEYFRAME_MODEL;
    const prompt = request.kind === 'characterReference'
      ? ('prop' in request.input ? propPrompt(request.input.prop, request.input.visualRules) : characterPrompt(request.input.character, request.input.visualRules))
      : keyframePrompt(request.input.shot, request.input.visualRules, request.input.referenceAssets.length, request.input.props);
    const input: Record<string, unknown> = {
      prompt, image_size: SIZE, num_images: 1, output_format: 'png', enable_prompt_expansion: false,
      enable_safety_checker: true, sync_mode: false,
    };
    if (request.input.seed !== undefined) input.seed = request.input.seed;
    if (request.kind === 'keyframe') {
      if (request.input.referenceAssets.length < referenceSlugs(request.input.shot).length) throw new Error('keyframe requires at least one reference per cast member and prop');
      if (request.input.referenceAssets.length < 1 || request.input.referenceAssets.length > 10) throw new Error('keyframe requires 1 to 10 reference assets');
      request.input.referenceAssets.forEach((asset) => trustedAssetPath(this.storage, asset.assetId, asset.localPath));
      input.image_urls = await Promise.all(request.input.referenceAssets.map((asset) => uploadTrustedAsset(this.storage, asset.assetId, asset.localPath)));
    }
    const submitted = await falCall('submit', () => fal.queue.submit(endpoint, { input: input as never }));
    return { provider: 'fal', requestId: requestId(submitted), kind: request.kind, reservationId: options.reservationId, request };
  }

  async poll(submitted: SubmittedGeneration): Promise<GenerationStatus> {
    const endpoint = submitted.kind === 'characterReference' ? CHARACTER_MODEL : KEYFRAME_MODEL;
    const status = await falCall('status', () => getFalClient().queue.status(endpoint, { requestId: submitted.requestId, logs: true }));
    const state = String((status as { status?: string }).status ?? '').toUpperCase();
    if (state === 'COMPLETED') return { state: 'completed', logs: (status as { logs?: Array<{ message?: string }> }).logs?.map((entry) => entry.message ?? '') };
    if (state === 'FAILED' || state === 'ERROR') return { state: 'failed', error: JSON.stringify(status) };
    return { state: state === 'IN_PROGRESS' || state === 'RUNNING' ? 'running' : 'queued' };
  }

  async collect(submitted: SubmittedGeneration, status: GenerationStatus): Promise<GenerationResult> {
    if (status.state !== 'completed') throw new Error(`cannot collect ${status.state} fal image`);
    const kind = submitted.kind as 'characterReference' | 'keyframe';
    const endpoint = kind === 'characterReference' ? CHARACTER_MODEL : KEYFRAME_MODEL;
    const result = await falCall('result', () => getFalClient().queue.result(endpoint, { requestId: submitted.requestId })) as unknown;
    const data = resultData(result);
    if (data.has_nsfw_concepts?.some(Boolean)) throw new Error('fal image result was rejected as unsafe');
    const image = data.images?.[0];
    if (!image?.url) throw new Error('fal image result has no image');
    const file = await downloadFalImage(image.url);
    return { kind, file, actualUsdMicros: FAL_IMAGE_PRICES[kind], model: endpoint, providerRequestId: submitted.requestId, seed: data.seed, sourceUrl: image.url };
  }
}

