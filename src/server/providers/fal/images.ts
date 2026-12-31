import { effectiveStyle } from '../../../shared/style.js';
import { startKeyframeShowsAction, type BibleInput, type BibleProp, type ShotListInput } from '../../../shared/schema/index.js';
import { frameReferenceSlugs } from '../../../shared/prop-frame.js';
import { spendOperation, type CharacterReferenceInput, type GenerationProvider, type GenerationRequest, type GenerationResult, type GenerationStatus, type CostEstimate, type SubmittedGeneration } from '../types.js';
import { assertFalContentAllowed, falCall, getFalClient } from './client.js';
import { collectMediaOutput, downloadFalImage, downloadSeedreamImage, FalMediaContentError, trustedAssetPath, uploadTrustedAsset } from './media.js';
import type { createAssetStorage } from '../../assets/storage.js';
import { falMediaProfile } from './profiles.js';
import { characterAnchors, distinctCastRule, framingLine, propDesign, propStateBlock, referenceSubject, shotComposition, stripTrailingPeriod, withoutMeasurements } from './subject-prompts.js';

const MIN_ESTIMATE = 10_000;
type ImageRequest = Extract<GenerationRequest, { kind: 'characterReference' | 'keyframe' }>;

function imageRequest(request: GenerationRequest): ImageRequest {
  if (request.kind !== 'characterReference' && request.kind !== 'keyframe') throw new Error(`fal image provider does not support ${request.kind}`);
  return request;
}

type KeyframeInput = Extract<GenerationRequest, { kind: 'keyframe' }>['input'];

/**
 * The input images of a keyframe request, in order: the frame it edits first (the keyframe version a fix edits, else the
 * start frame of an end keyframe), then the references. A plain keyframe sends only its references.
 */
export function keyframeImages(input: Pick<KeyframeInput, 'referenceAssets' | 'end' | 'fix'>): Array<{ assetId: string; localPath: string }> {
  const edited = input.fix?.source ?? input.end?.start;
  return [...(edited ? [{ assetId: edited.assetId, localPath: edited.localPath }] : []), ...input.referenceAssets];
}

function checkReferences(request: ImageRequest): void {
  if (request.kind !== 'keyframe') return;
  const count = request.input.referenceAssets.length;
  if (keyframeImages(request.input).length > 10) throw new Error('keyframe supports at most 10 reference assets, counting the frame an edit starts from');
  // the start frame of an end keyframe is not a reference: it never stands in for a missing one
  if (count < frameReferenceSlugs(request.input.shot, request.input.subjects?.props ?? [], request.input.end ? 'closing' : 'opening').length) throw new Error('keyframe requires at least one reference per cast member and prop');
}

function isTextOnlyKeyframe(request: ImageRequest): boolean {
  return request.kind === 'keyframe' && keyframeImages(request.input).length === 0;
}

function imageRoute(request: ImageRequest) {
  const profile = falMediaProfile(request.input.mediaProfile);
  // A text-only keyframe uses the same text-to-image route as a canonical reference, not its prompt.
  return request.kind === 'characterReference' || isTextOnlyKeyframe(request) ? profile.characterReference : profile.keyframe;
}

type FalImage = { url: string; content_type?: string; width?: number; height?: number };
type QueueResult = { data: { images: FalImage[]; seed?: number; has_nsfw_concepts?: boolean[]; prompt?: string } };

const list = (items: string[]) => items.join(', ');
const referenceBackdrop = 'Use a plain, light neutral gray backdrop with no color swatches, stripes, or panels.';
// a bible palette can name a place (“ocean vermilion”); read literally, it paints that place, so it is framed as accents
// and place words are dropped: “ocean vermilion” still painted the sea red under the accent framing alone
const PLACE_WORD = /^(?:ocean|sea|seas|sky|skies|water|waves?|river|lake|beach|shore|coast|harbou?rs?|piers?|docks?|wharfs?|quays?|sand|grass|forest|mist|fog|clouds?|sunset|sunrise|dawn|dusk|moon|sun|snow|earth|soil|field|hills?|mountains?|meadow|street|city)$/i;
// standard color names that contain a place word name a hue, not a place: an entry that includes one stays whole
const COMPOUND_COLOR = /\b(?:sea[- ]?(?:green|foam|glass)|sky[- ]blue|forest[- ]green|snow[- ]white|(?:desert[- ])?sand|moss[- ]green|olive|midnight[- ]blue|sunset[- ]orange|earth[- ]brown)\b/i;
const BASIC_HUE = /^(?:red|green|blue|yellow|orange|purple|violet|pink|brown|white|black|gr[ae]y)$/i;
// a word that names a color on its own; “misty” or “pale” only qualify one
const HUE_WORD = /^(?:red|green|blue|yellow|orange|purple|violet|pink|brown|white|black|gr[ae]y|vermill?ion|crimson|scarlet|ochre|teal|cyan|magenta|indigo|amber|gold|golden|silver|ivory|cream|beige|tan|maroon|navy|turquoise|coral|peach|lavender|lilac|mauve|rust|copper|bronze|jade|emerald|sage|slate|charcoal|cobalt|azure|cerulean|ultramarine|umber|sienna|khaki|mint|lime|plum|burgundy|rose|saffron|mustard|aqua|celadon|sepia|taupe|ash|pearl|ruby|sapphire|ink|cinnabar)$/i;
function accentColor(entry: string): string {
  if (COMPOUND_COLOR.test(entry)) return entry;
  const kept = entry.split(/\s+/).filter((word) => !word.split('-').some((part) => PLACE_WORD.test(part))).join(' ');
  // dropping the place word must leave a hue of its own: “sky-blue” or “sea green” would lose what the color is,
  // and “misty sea” would leave only “misty”
  const hasHue = kept.split(/[\s-]+/).some((word) => HUE_WORD.test(word));
  return !hasHue || BASIC_HUE.test(kept) ? entry : kept;
}
const paletteLine = (palette: string[]) => `Palette accents for the overall color mood (not the literal colors of the sea, sky, ground, or other named places or things): ${list(palette.map(accentColor))}.`;
// an identity anchor can name a held object (“always grips the spool”); a reference that draws it puts that object in every shot
const characterOnly = 'Show the character alone with empty, relaxed hands: no held objects, tools, or props, even if an anchor names one. Worn wardrobe and accessories stay.';
const propSurface = 'No measurements or dimension labels (such as “25cm”) on the object. Keep markings as described, legible; do not add any undescribed text, labels, numbers, or logos.';

function animeStyleBlock(style: ReturnType<typeof effectiveStyle>, scope: 'reference' | 'keyframe'): string {
  const brief = style.brief!;
  const palette = scope === 'keyframe' ? `${paletteLine(style.palette)} ` : '';
  return `Anime rendering style:\nLinework: ${brief.linework}\nShading: ${brief.shading}\nCharacter design (apply without changing specified faces, hair, proportions, or wardrobe): ${brief.characterDesign}\nFraming: ${brief.framing}\n${palette}Never recolor established wardrobe or props.`;
}
/** The prompt of a canonical reference: a prop's, or a character's drawn without the bible props it holds. */
export function referencePrompt(input: CharacterReferenceInput): string {
  return 'prop' in input ? propPrompt(input.prop, input.visualRules) : characterPrompt(input.character, input.visualRules, input.props);
}

export function characterPrompt(subject: BibleInput['characters'][number], visualRules: BibleInput['visualRules'], props: Pick<BibleProp, 'slug' | 'name'>[] = []): string {
  const character = referenceSubject(subject, props);
  const style = effectiveStyle(visualRules);
  if (style.mode === 'anime') {
    return `Canonical reference for the original character ${character.name}, ${character.role}. One person only. ${character.description}. Distinctive identity anchors: ${list(character.identityRules)}. Exact canonical wardrobe: ${character.wardrobe}. Neutral standing three-quarter pose with calm expression. Show the full head, hands, and wardrobe details. ${characterOnly} Vertical 9:16 with safe margins. ${referenceBackdrop} No decorative border, text, labels, numbers, measurements, logo, or collage.\n\n${animeStyleBlock(style, 'reference')}`;
  }
  return `Canonical character reference for ${character.name}, ${character.role}. One person only. ${character.description}. Stable facial geometry and visible identity. Distinctive identity anchors: ${list(character.identityRules)}. Exact canonical wardrobe: ${character.wardrobe}. Neutral standing three-quarter portrait, hands visible, calm neutral expression. ${characterOnly} Eye-level camera, even soft key light, true-to-life skin texture, full head and clothing details visible. Vertical 9:16 composition, centered with safe margins, lens and lighting guidance ${list(visualRules.lensLighting)}. ${referenceBackdrop} No text, labels, numbers, measurements, logo, collage, duplicate person, costume variation, props covering the face, extreme expression, or dramatic motion.`;
}

export function propPrompt(prop: BibleProp, visualRules: BibleInput['visualRules']): string {
  if (!prop.neutralAppearance?.trim()) throw new Error('A neutral appearance is required for a prop reference.');
  const appearance = stripTrailingPeriod(withoutMeasurements(prop.neutralAppearance));
  const state = 'Show the prop in its neutral initial state, before any story-driven change (for example, a lantern is unlit).';
  const style = effectiveStyle(visualRules);
  if (style.mode === 'anime') {
    return `Canonical reference of the original prop ${prop.name}. ${appearance}. ${state} One object only, isolated, centered, full object visible. Vertical 9:16 with safe margins. ${referenceBackdrop} ${propSurface} No decorative border, hands, people, collage, or duplicates.\n\n${animeStyleBlock(style, 'reference')}`;
  }
  return `Canonical product reference of ${prop.name}. ${appearance}. ${state} One object only, isolated, centered, full object visible, even soft light, vertical 9:16 composition with safe margins, lens and lighting guidance ${list(visualRules.lensLighting)}. ${referenceBackdrop} ${propSurface} No hands, no person, no collage, no duplicate object.`;
}

/** The prompt of a keyframe request: the opening still, with `end` the same shot at its last moment, or with `fix` an edit of one version. */
export function keyframeRequestPrompt(input: Pick<KeyframeInput, 'shot' | 'visualRules' | 'referenceAssets' | 'subjects' | 'end' | 'fix'>): string {
  if (input.fix) return fixKeyframePrompt(input.shot, input.fix.instruction, input.referenceAssets.length, input.subjects, input.end ? 'closing' : 'opening');
  return input.end
    ? endKeyframePrompt(input.shot, input.visualRules, input.end.endState, input.referenceAssets.length, input.subjects)
    : keyframePrompt(input.shot, input.visualRules, input.referenceAssets.length, input.subjects);
}

/** One line per reference image; `offset` input images (the start frame of an end keyframe) come before them. */
function referenceBinding(shot: ShotListInput['shots'][number], referenceCount: number, subjects: Pick<BibleInput, 'characters' | 'props'> | undefined, offset: number, moment: 'opening' | 'closing'): string {
  // the images of this still, in order: the cast, then each prop at least partly in frame (a prop kept out sends none)
  const slugs = frameReferenceSlugs(shot, subjects?.props ?? [], moment);
  const castBySlug = new Map(subjects?.characters.map((character) => [character.slug, character]));
  const propsBySlug = new Map(subjects?.props.map((prop) => [prop.slug, prop]));
  const refs = Array.from({ length: referenceCount }, (_, index) => {
    const position = ordinal(index + 1 + offset);
    const castSlug = index < shot.castSlugs.length ? slugs[index] : undefined;
    if (castSlug) {
      const character = castBySlug.get(castSlug);
      const label = character ? `${character.name} (${characterAnchors(character, 420)})` : castSlug;
      return `- the ${position} image is the canonical identity and wardrobe reference for ${label}; preserve face geometry, age, skin, hair, body proportions, and exact wardrobe.`;
    }
    const propSlug = castSlug ? undefined : slugs[index];
    if (propSlug) {
      const prop = propsBySlug.get(propSlug);
      const design = propDesign(prop, shot);
      const label = prop ? `${prop.name}${design ? ` (${design})` : ''}` : propSlug;
      // the reference shows all of the prop; a frame that shows part of it, or only another thing, says so
      const framing = framingLine(shot, prop ?? { slug: propSlug, name: propSlug }, moment);
      return `- the ${position} image is the canonical design reference for the ${label}; preserve shape, materials, colors, markings, and wear exactly. scale, angle, and lighting follow the target frame. use the reference for design; use the shot state for its current condition.${framing && ` ${framing}`}`;
    }
    return `- the ${position} image is an additional approved visual reference; use it only for continuity and composition.`;
  }).join('\n');
  return refs ? `Reference binding:\n${refs}\n${shot.castSlugs.length >= 2 ? `${distinctCastRule}\n` : ''}` : '';
}

export function keyframePrompt(
  shot: ShotListInput['shots'][number],
  visualRules: BibleInput['visualRules'],
  referenceCount?: number,
  subjects?: Pick<BibleInput, 'characters' | 'props'>,
): string {
  const style = effectiveStyle(visualRules);
  const binding = referenceBinding(shot, referenceCount ?? frameReferenceSlugs(shot, subjects?.props ?? [], 'opening').length, subjects, 0, 'opening');
  const propStates = propStateBlock(shot, 'opening', subjects?.props);
  const stateDirection = propStates
    // naming a light to leave out (“do not copy its glow”) drew the light: the state alone sets the condition
    ? `${propStates} For any listed override, take only the prop’s design (shape, materials, colors, markings) from its reference and its condition only from this state. Show only the opening state in this still; it takes priority over any conflicting shot directions.\n\n`
    : '';
  const action = startKeyframeShowsAction(shot) ? ` ${stripTrailingPeriod(shot.action)}.` : '';
  const composition = shotComposition(shot);
  if (style.mode === 'anime') {
    return `Create one keyframe for a vertical 9:16 microdrama shot.\n\n${binding && `${binding}References fix identity and design, not pose, crop, or background.\n\n`}${stateDirection}Target frame: ${stripTrailingPeriod(shot.framing)}.${action} Shot image direction: ${stripTrailingPeriod(shot.imagePrompt)}. Location: ${shot.locationSlug}. Continuity: ${stripTrailingPeriod(shot.continuityNotes)}. Preserve screen direction and eyelines. Single still frame, clear phone-readable silhouette, safe margins, no text, subtitles, logos, or motion blur. ${composition}\n\n${animeStyleBlock(style, 'keyframe')}`;
  }
  return `Create one final cinematic keyframe for a vertical 9:16 microdrama shot.\n\n${binding && `${binding}\n`}${stateDirection}Target frame: ${stripTrailingPeriod(shot.framing)}.${action} Shot image direction: ${stripTrailingPeriod(shot.imagePrompt)}. Location: ${shot.locationSlug}. Continuity: ${stripTrailingPeriod(shot.continuityNotes)}. Preserve screen direction and eyelines. ${paletteLine(visualRules.palette)} Lens and lighting guidance ${list(visualRules.lensLighting)}. Single still frame, clear phone-readable silhouette, safe margins for 9:16, no camera-motion language, no text, subtitles, logos, or motion blur. ${composition}`;
}

/** The end keyframe: an edit of the approved start frame (the first image) to the shot's last moment, with the same references after it. */
export function endKeyframePrompt(
  shot: ShotListInput['shots'][number],
  visualRules: BibleInput['visualRules'],
  endState: string,
  referenceCount?: number,
  subjects?: Pick<BibleInput, 'characters' | 'props'>,
): string {
  const style = effectiveStyle(visualRules);
  const binding = referenceBinding(shot, referenceCount ?? frameReferenceSlugs(shot, subjects?.props ?? [], 'closing').length, subjects, 1, 'closing');
  const propStates = propStateBlock(shot, 'closing', subjects?.props);
  const stateDirection = propStates ? `${propStates} Show only these closing states in this still.\n\n` : '';
  const start = `The first image is the start frame of this shot. Draw the same shot at its last moment: ${stripTrailingPeriod(endState)}. Keep the camera, framing, place, character identities, wardrobe, prop designs, and rendering style of the start frame. Change only what the end state names.`;
  const tail = `Shot action: ${stripTrailingPeriod(shot.action)}. Location: ${shot.locationSlug}. Continuity: ${stripTrailingPeriod(shot.continuityNotes)}. Preserve screen direction and eyelines. Single still frame, clear phone-readable silhouette, safe margins, no text, subtitles, logos, or motion blur. ${shotComposition(shot)}`;
  const header = `Create the last frame of a vertical 9:16 microdrama shot.\n\n${start}\n\n${binding && `${binding}References fix identity and design, not pose, crop, or background.\n\n`}${stateDirection}${tail}`;
  return style.mode === 'anime' ? `${header}\n\n${animeStyleBlock(style, 'keyframe')}` : header;
}
/**
 * A fix of one keyframe version (the first image) by a written instruction, with the frame's references after it: the
 * image model keeps the drawn frame and changes only what the instruction names, so a defect a redraw repeats can go.
 */
export function fixKeyframePrompt(
  shot: ShotListInput['shots'][number],
  instruction: string,
  referenceCount: number,
  subjects: Pick<BibleInput, 'characters' | 'props'> | undefined,
  moment: 'opening' | 'closing' = 'opening',
): string {
  const binding = referenceBinding(shot, referenceCount, subjects, 1, moment);
  return `Edit the first image, a keyframe of a vertical 9:16 microdrama shot. ${stripTrailingPeriod(instruction.trim())}.\n\nChange only what this instruction names. Keep everything else exactly as in the first image: the camera, framing, and composition; each character's face, hair, outfit, and pose; each prop's design; the background, the light, and the rendering style. No text, subtitles, or logos.${binding && `\n\n${binding}References fix identity and design only; the first image sets everything else.`}`;
}
function ordinal(index: number): string { return ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth', 'ninth', 'tenth'][index - 1] ?? `${index}th`; }
function requestId(value: unknown): string { const id = (value as { request_id?: string }).request_id; if (!id) throw new Error('fal did not return a request id'); return id; }
function resultData(value: unknown): QueueResult['data'] { return (value as QueueResult | undefined)?.data ?? value as QueueResult['data']; }

type Storage = ReturnType<typeof createAssetStorage>;

export class FalImageProvider implements GenerationProvider {
  readonly name = 'fal' as const;
  constructor(private readonly storage: Storage) {}
  estimate(request: GenerationRequest): CostEstimate {
    const image = imageRequest(request);
    checkReferences(image);
    const { endpoint, usdMicros } = imageRoute(image);
    return { usdMicros: isTextOnlyKeyframe(image) ? usdMicros : Math.max(MIN_ESTIMATE, usdMicros), model: endpoint, operation: spendOperation(image), repair: false };
  }

  async submit(request: GenerationRequest, options: { reservationId: string }): Promise<SubmittedGeneration> {
    if (!options.reservationId?.trim()) throw new Error('reservationId is required');
    const image = imageRequest(request);
    checkReferences(image);
    const { endpoint, params, usdMicros } = imageRoute(image);
    const prompt = image.kind === 'characterReference' ? referencePrompt(image.input) : keyframeRequestPrompt(image.input);
    const input: Record<string, unknown> = { ...params, prompt };
    if (image.input.seed !== undefined) input.seed = image.input.seed;
    // an end keyframe edits its start frame and a fix its keyframe version: that frame is the first image, then the references
    const images = image.kind === 'keyframe' ? keyframeImages(image.input) : [];
    if (images.length > 0) {
      images.forEach((asset) => trustedAssetPath(this.storage, asset.assetId, asset.localPath));
      input.image_urls = await Promise.all(images.map((asset) => uploadTrustedAsset(this.storage, asset.assetId, asset.localPath)));
    }
    const submitted = await falCall('submit', () => getFalClient().queue.submit(endpoint, { input: input as never }));
    return {
      provider: 'fal', requestId: requestId(submitted), kind: image.kind, reservationId: options.reservationId, request: image,
      media: { endpoint, params: input, billing: { unit: 'image', units: 1, usdMicros } },
    };
  }

  async poll(submitted: SubmittedGeneration): Promise<GenerationStatus> {
    const endpoint = submitted.media?.endpoint ?? imageRoute(imageRequest(submitted.request)).endpoint;
    const status = await falCall('status', () => getFalClient().queue.status(endpoint, { requestId: submitted.requestId, logs: true }));
    const state = String((status as { status?: string }).status ?? '').toUpperCase();
    const error = (status as { error?: unknown }).error;
    assertFalContentAllowed(error ?? status);
    if (state === 'COMPLETED' && error) return { state: 'failed', error: JSON.stringify(error) };
    if (state === 'COMPLETED') return { state: 'completed', logs: (status as { logs?: Array<{ message?: string }> }).logs?.map((entry) => entry.message ?? '') };
    if (state === 'FAILED' || state === 'ERROR') return { state: 'failed', error: JSON.stringify(status) };
    return { state: state === 'IN_PROGRESS' || state === 'RUNNING' ? 'running' : 'queued' };
  }

  async collect(submitted: SubmittedGeneration, status: GenerationStatus): Promise<GenerationResult> {
    if (status.state !== 'completed') throw new Error(`cannot collect ${status.state} fal image`);
    const image = imageRequest(submitted.request);
    const { kind, input } = image;
    const route = imageRoute(image);
    const media = submitted.media ?? {
      endpoint: route.endpoint, params: route.params, billing: { unit: 'image', units: 1, usdMicros: route.usdMicros },
    };
    const result = await falCall('result', () => getFalClient().queue.result(media.endpoint, { requestId: submitted.requestId })) as unknown;
    const data = resultData(result);
    const meta = { actualUsdMicros: media.billing.usdMicros, model: media.endpoint, providerRequestId: submitted.requestId, seed: data?.seed ?? input.seed, media };
    return collectMediaOutput(meta, async () => {
      if (data?.has_nsfw_concepts?.some(Boolean)) throw new FalMediaContentError('fal image result was rejected as unsafe');
      const sourceUrl = data?.images?.[0]?.url;
      if (!sourceUrl) throw new FalMediaContentError('fal image result has no image');
      const file = await (input.mediaProfile === 'anime' ? downloadSeedreamImage(sourceUrl) : downloadFalImage(sourceUrl));
      return { kind, file, ...meta, sourceUrl };
    });
  }
}
