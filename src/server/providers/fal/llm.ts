import { CaptionOutput, captionCoverageIssues, hasReadableCaption, readableCaption } from '../../../shared/captions.js';
import type { CaptionLine } from '../../../shared/captions.js';
import { Bible, Script, ShotList } from '../../../shared/schema/index.js';
import type { BibleInput, ScriptInput, ShotListInput } from '../../../shared/schema/index.js';
import { HOOK_SECONDS_MAX, maxShotListSeconds, SHOT_SECONDS_MIN, SHOT_SECONDS_MAX } from '../../../shared/shot-limits.js';
import { GenerationOutputError } from '../types.js';
import type { GenerationProvider, GenerationRequest, GenerationResult, GenerationStatus, LlmUsage, SubmittedGeneration } from '../types.js';
import { falCall, getFalClient } from './client.js';
import { requiredShotCount } from '../../pipeline/shot-list.js';
import { buildPrompt } from './prompts.js';

const ENDPOINT = 'openrouter/router';
const WRITING_MODEL = 'google/gemini-3.8-flash';
// fal bills per input/completion token: https://fal.ai/models/openrouter/router/llms.txt
// Live fal usage.cost: 594 input / 2270 completion = $0.017916;
// 594 input / 28 completion = $0.001101. These are fal rates, not the upstream list price.
const INPUT_USD_PER_MILLION = 1.50;
const COMPLETION_USD_PER_MILLION = 7.50;
// Both probes billed 594 prompt tokens for 2,634 app-sent UTF-8 bytes. Subtracting
// the byte bound leaves no positive residual: max(594 - 2_634, 0) + 512 = 512.
// This is headroom for fal/OpenRouter framing, not a measured provider guarantee.
const ROUTER_FRAMING_TOKENS = 512;
const kindForSchema = (kind: 'bible' | 'script' | 'shotList') => kind === 'bible' ? Bible : kind === 'script' ? Script : ShotList;

type DocumentLlmRequest = Extract<GenerationRequest, { kind: 'bible' | 'script' | 'shotList' }>;
type LlmRequest = DocumentLlmRequest | Extract<GenerationRequest, { kind: 'captions' }>;

function routerInput(request: LlmRequest) {
  const { prompt, systemPrompt, temperature, maxTokens } = buildPrompt(request.kind, request.input);
  return {
    model: WRITING_MODEL, prompt, system_prompt: systemPrompt, temperature,
    // max_tokens includes billed reasoning; no separate reasoning budget or web search.
    // https://openrouter.ai/docs/guides/best-practices/reasoning-tokens#reasoning-tokens-and-max_tokens
    max_tokens: maxTokens, reasoning: true, enable_web_search: false, enable_safety_checker: true,
  };
}

function modeledMaximum(input: ReturnType<typeof routerInput>): number {
  // Each text token covers at least one UTF-8 byte. All app-sent model text, including
  // JSON examples and format instructions, is in these two fields.
  const sentBytes = Buffer.byteLength(input.prompt, 'utf8') + Buffer.byteLength(input.system_prompt, 'utf8');
  return Math.ceil((sentBytes + ROUTER_FRAMING_TOKENS) * INPUT_USD_PER_MILLION + input.max_tokens * COMPLETION_USD_PER_MILLION);
}

type FalUsage = {
  cost?: number | null;
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  reasoning_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
};
type FalResult = { requestId?: string; data?: { output?: string; partial?: boolean; error?: string | null; usage?: FalUsage } };
type FalStatus = { status: string; logs?: Array<{ message?: string }> };

export class FalEnvelopeError extends Error {
  constructor(message: string) { super(message); this.name = 'FalEnvelopeError'; }
}

export class FalUsageCostError extends Error {
  constructor() { super('fal returned an absent, null, negative, or non-finite usage.cost'); this.name = 'FalUsageCostError'; }
}

type SchemaErrorContext = { actualUsdMicros: number; providerRequestId: string; model: string; usage: LlmUsage };

type RepairDetails = { invalidOutput: string; issues: string[]; repairAllowed: boolean };

export class LlmSchemaError extends GenerationOutputError {
  constructor(repair: RepairDetails, context: SchemaErrorContext) {
    super(context.actualUsdMicros, context.providerRequestId, context.model, repair, context.usage);
    this.message = `fal returned invalid ${repair.repairAllowed ? 'repairable ' : ''}JSON: ${repair.issues.join('; ')}`;
    this.name = 'LlmSchemaError';
  }

  get invalidOutput(): string { return this.repair!.invalidOutput; }
  get issues(): string[] { return this.repair!.issues; }
  get repairAllowed(): boolean { return this.repair!.repairAllowed; }
}

function stripFence(output: string): string {
  const match = /^```(?:json)?\s*([\s\S]*?)\s*```$/.exec(output.trim());
  return match ? match[1] : output.trim();
}

function parseJsonDocument(kind: 'bible' | 'script' | 'shotList', output: string, repairAllowed: boolean, context: SchemaErrorContext): BibleInput | ScriptInput | ShotListInput {
  let value: unknown;
  try { value = JSON.parse(stripFence(output)); } catch { throw new LlmSchemaError({ invalidOutput: output, issues: ['output is not valid JSON'], repairAllowed }, context); }
  const parsed = kindForSchema(kind).safeParse(value);
  if (!parsed.success) throw new LlmSchemaError({ invalidOutput: output, issues: parsed.error.issues.map((issue) => `${issue.path.length ? `/${issue.path.join('/')}` : '/'}: ${issue.message}`), repairAllowed }, context);
  return parsed.data as BibleInput | ScriptInput | ShotListInput;
}

function normalizeDurations(durations: number[], targetSeconds: number): number[] | undefined {
  if (targetSeconds < durations.length * SHOT_SECONDS_MIN || targetSeconds > maxShotListSeconds(durations.length)) return undefined;
  const originalTotal = durations.reduce((sum, duration) => sum + duration, 0);
  type Candidate = { values: number[]; changed: number; distortion: number };
  let totals = new Map<number, Candidate>([[0, { values: [], changed: 0, distortion: 0 }]]);
  for (const original of durations) {
    const next = new Map<number, Candidate>();
    for (const [total, candidate] of totals) {
      for (let duration = SHOT_SECONDS_MIN; duration <= (candidate.values.length === 0 ? HOOK_SECONDS_MAX : SHOT_SECONDS_MAX); duration += 1) {
        const value = {
          values: [...candidate.values, duration],
          changed: candidate.changed + Number(duration !== original),
          distortion: candidate.distortion + (duration * originalTotal - original * targetSeconds) ** 2,
        };
        const current = next.get(total + duration);
        if (!current || value.changed < current.changed || (value.changed === current.changed && value.distortion < current.distortion)) next.set(total + duration, value);
      }
    }
    totals = next;
  }
  return totals.get(targetSeconds)?.values;
}

const scriptWords = (text: string): string[] => [...(text.toLowerCase().normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? [])];
const scriptStopWords = new Set(['a', 'an', 'and', 'are', 'at', 'before', 'by', 'for', 'from', 'her', 'his', 'in', 'into', 'is', 'of', 'on', 'or', 'the', 'to', 'with']);
const wordStem = (word: string): string => {
  if (!/^[a-z0-9]+$/u.test(word)) return word;
  if (word.length > 5 && word.endsWith('ies')) return `${word.slice(0, -3)}y`;
  for (const suffix of ['ing', 'ed', 'es', 's']) if (word.length > suffix.length + 2 && word.endsWith(suffix)) return word.slice(0, -suffix.length);
  return word;
};
const isAsciiWord = (word: string) => /^[a-z0-9]+$/u.test(word);
const wordTerms = (word: string): string[] => {
  if (isAsciiWord(word)) return [wordStem(word)];
  return word.length < 2 ? [] : Array.from({ length: word.length - 1 }, (_, index) => word.slice(index, index + 2));
};
const groundingTerms = (text: string): string[] => scriptWords(text).flatMap(wordTerms);
const groundedIn = (text: string, sourceTerms: readonly string[]): boolean => {
  const target = new Set(groundingTerms(text));
  return sourceTerms.some((term) => target.has(term));
};
const characterTerms = (character: BibleInput['characters'][number]) => groundingTerms(`${character.name} ${character.slug}`);
const storyTerms = (text: string, names?: ReadonlySet<string>): string[] => scriptWords(text)
  .filter((word) => !isAsciiWord(word) || (word.length > 2 && !scriptStopWords.has(word)))
  .flatMap(wordTerms).filter((term) => !names?.has(term));

function storyContractIssues(firstText: string, lastText: string, script: ScriptInput, names: ReadonlySet<string>, lastCaption?: string) {
  const hookTerms = storyTerms(script.hook.text, names);
  const cliffhangerTerms = storyTerms(script.cliffhanger.text, names);
  return {
    hookMissing: !firstText || (hookTerms.length > 0 && !groundedIn(firstText, hookTerms)),
    cliffhangerMissing: !lastText || (cliffhangerTerms.length > 0 && (
      !groundedIn(lastText, cliffhangerTerms) || (lastCaption !== undefined && !groundedIn(lastCaption, cliffhangerTerms))
    )),
  };
}

export function validateAndNormalizeShotList(parsed: ShotListInput, output: string, repairAllowed: boolean, request: Extract<GenerationRequest, { kind: 'shotList' }>, context: SchemaErrorContext): ShotListInput {
  let shots = parsed.shots;
  const issues: string[] = [];
  const knownCharacters = new Set(request.input.bible.characters.map((character) => character.slug));
  const knownLocations = new Set(request.input.bible.locations.map((location) => location.slug));
  if (shots.some((shot) => shot.castSlugs.some((slug) => !knownCharacters.has(slug)))) issues.push('/shots/castSlugs: unknown character slug');
  if (shots.some((shot) => !knownLocations.has(shot.locationSlug))) issues.push('/shots/locationSlug: unknown location slug');
  if (shots.some((shot, index) => shot.ordinal !== index + 1)) issues.push('/shots/ordinal: must be contiguous');
  const names = new Set(request.input.bible.characters.flatMap(characterTerms));
  const firstShot = shots[0];
  const hookText = [firstShot?.action, firstShot?.dialogue, firstShot?.subtitle].filter((value): value is string => Boolean(value)).join(' ');
  const finalShot = shots.at(-1);
  const finalCaption = [finalShot?.dialogue, finalShot?.subtitle].filter((value): value is string => Boolean(value)).join(' ');
  const story = storyContractIssues(hookText, finalShot?.action ?? '', request.input.script, names, finalCaption);
  if (firstShot && firstShot.durationSeconds > HOOK_SECONDS_MAX) issues.push(`/shots/0/durationSeconds: hook shot must be ${HOOK_SECONDS_MAX} seconds or less`);
  if (story.hookMissing) issues.push('/shots/0: must stage the approved script hook in action or dialogue/subtitle');
  const interior = shots.slice(1, -1);
  const repeatedAction = new Set(interior.map((shot) => shot.action.trim().toLowerCase())).size !== interior.length;
  const interiorDialogue = interior.map((shot) => (shot.dialogue ?? shot.subtitle)?.trim().toLowerCase()).filter((value): value is string => Boolean(value));
  const repeatedDialogue = new Set(interiorDialogue).size !== interiorDialogue.length;
  if (repeatedAction || repeatedDialogue) issues.push('/shots: interior shots must not repeat the same action or dialogue');
  if (story.cliffhangerMissing) issues.push('/shots/last: must stage and caption the approved script cliffhanger');
  const shotCount = requiredShotCount(request.input.targetSeconds);
  if (shots.length < shotCount.min) issues.push(`/shots: produce ${shotCount.text} shots; ${shots.length} shots can total at most ${maxShotListSeconds(shots.length)} s`);
  else if (shots.length > shotCount.max) issues.push(`/shots: produce ${shotCount.text} shots; ${shots.length} shots need at least ${shots.length * SHOT_SECONDS_MIN} s`);
  else if (shots.reduce((sum, shot) => sum + shot.durationSeconds, 0) !== request.input.targetSeconds) {
    const durations = issues.length ? undefined : normalizeDurations(shots.map((shot) => shot.durationSeconds), request.input.targetSeconds);
    if (durations) shots = shots.map((shot, index) => ({ ...shot, durationSeconds: durations[index] }));
    else issues.push('/shots/durationSeconds: total must equal requested targetSeconds');
  }
  if (!hasReadableCaption(shots)) issues.push('/shots: at least one dialogue or subtitle line is required');
  if (issues.length) throw new LlmSchemaError({ invalidOutput: output, issues, repairAllowed }, context);
  return { shots };
}

const scriptText = (script: ScriptInput) => [script.hook.text, ...script.beats.flatMap((beat) => [beat.visual, beat.dialogue, beat.caption].filter((value): value is string => Boolean(value))), script.cliffhanger.text].join(' ');
export function validateScript(script: ScriptInput, request: Extract<GenerationRequest, { kind: 'script' }>, output: string, repairAllowed: boolean, context: SchemaErrorContext): ScriptInput {
  const issues: string[] = [];
  const allText = scriptText(script);
  const characters = request.input.bible.characters.map(characterTerms);
  const names = new Set(characters.flat());
  const premiseCharacters = characters.filter((terms) => groundedIn(request.input.bible.premise, terms));
  const hasPremiseCharacter = (premiseCharacters.length ? premiseCharacters : characters).some((terms) => groundedIn(allText, terms));
  const premiseConcept = storyTerms(request.input.bible.premise, names);
  const conflictMarkers = ['betray', 'conflict', 'confront', 'danger', 'escape', 'lie', 'lose', 'proof', 'secret', 'threat'];
  const hasCentralConflict = groundedIn(allText, premiseConcept)
    || groundedIn(allText, conflictMarkers.flatMap(wordTerms));
  if (!hasPremiseCharacter || !hasCentralConflict) issues.push('/beats: must include the premise character and central conflict');

  const beatText = (beat: ScriptInput['beats'][number]) => [beat.visual, beat.dialogue, beat.caption].filter(Boolean).join(' ');
  const story = storyContractIssues(beatText(script.beats[0]), beatText(script.beats[script.beats.length - 1]), script, names);
  if (story.hookMissing) issues.push(`/beats/0: must stage the hook in shot 1 within ${HOOK_SECONDS_MAX} seconds`);

  const interior = script.beats.slice(1, -1).map((beat) => storyTerms(beat.visual).join(' ')).filter(Boolean);
  if (new Set(interior).size !== interior.length) issues.push('/beats: interior beats must escalate instead of repeating');

  if (story.cliffhangerMissing) issues.push(`/beats/${script.beats.length - 1}: final shot must stage the unresolved cliffhanger`);
  if (issues.length) throw new LlmSchemaError({ invalidOutput: output, issues, repairAllowed }, context);
  return script;
}

function parseDocument(kind: 'bible' | 'script' | 'shotList', output: string, repairAllowed: boolean, request: DocumentLlmRequest, context: SchemaErrorContext): BibleInput | ScriptInput | ShotListInput {
  const parsed = parseJsonDocument(kind, output, repairAllowed, context);
  if (kind === 'shotList') return validateAndNormalizeShotList(parsed as ShotListInput, output, repairAllowed, request as Extract<GenerationRequest, { kind: 'shotList' }>, context);
  if (kind === 'script') {
    if ((parsed as ScriptInput).targetSeconds !== request.input.targetSeconds) {
      throw new LlmSchemaError({ invalidOutput: output, issues: ['/targetSeconds: must equal requested targetSeconds'], repairAllowed }, context);
    }
    return validateScript(parsed as ScriptInput, request as Extract<GenerationRequest, { kind: 'script' }>, output, repairAllowed, context);
  }
  return parsed;
}

const schemaKeys = new Set(['$schema', 'type', 'properties', 'required', 'additionalProperties']);
const captionWords = (text: string) => text.toLowerCase().replace(/[’']s\b/g, '').match(/[a-z0-9]+/g) ?? [];
const commonWords = new Set(['a', 'an', 'and', 'as', 'at', 'from', 'her', 'his', 'in', 'into', 'of', 'on', 'the', 'to', 'up', 'with']);

function stageDirectionIssues(request: Extract<GenerationRequest, { kind: 'captions' }>, captions: readonly CaptionLine[]): string[] {
  const shots = new Map(request.input.shots.map((shot) => [shot.id, shot]));
  return captions.flatMap((caption, index) => {
    const shot = shots.get(caption.shotId);
    const line = readableCaption(caption);
    if (!shot || !line) return [];
    const lineWords = captionWords(line);
    const speakerLabel = caption.dialogue?.match(/^[\p{L}\p{N}][\p{L}\p{N} .’'-]{0,39}:\s*\S/u);
    const subjects = new Set(['he', 'she', 'they', 'it', ...shot.content.castSlugs.flatMap(captionWords)]);
    if (speakerLabel || !subjects.has(lineWords[0] ?? '')) return [];
    const actionWords = new Set(captionWords(shot.content.action).filter((word) => !commonWords.has(word)));
    const overlap = new Set(lineWords.filter((word) => !commonWords.has(word) && actionWords.has(word))).size;
    return overlap >= 3 ? [`/captions/${index}: write dialogue or short on-screen text, not a third-person stage direction copied from shot action`] : [];
  });
}

function parseCaptions(output: string, request: Extract<GenerationRequest, { kind: 'captions' }>, context: SchemaErrorContext) {
  let value: unknown;
  try { value = JSON.parse(stripFence(output)); } catch { throw new LlmSchemaError({ invalidOutput: output, issues: ['output is not valid JSON'], repairAllowed: false }, context); }
  if (value && typeof value === 'object' && Object.keys(value).some((key) => schemaKeys.has(key))) {
    throw new LlmSchemaError({ invalidOutput: output, issues: ['/captions: output echoes a JSON schema instead of caption rows'], repairAllowed: false }, context);
  }
  const parsed = CaptionOutput.safeParse(value);
  const issues = parsed.success ? [] : parsed.error.issues.map((issue) => `${issue.path.length ? `/${issue.path.join('/')}` : '/'}: ${issue.message}`);
  if (parsed.success) {
    const expected = request.input.shots.map(({ id }) => id);
    const actual = parsed.data.captions.map(({ shotId }) => shotId);
    if (new Set(actual).size !== actual.length) issues.push('/captions/shotId: duplicate shot id');
    if (expected.some((id) => !actual.includes(id))) issues.push('/captions/shotId: missing shot id');
    if (actual.some((id) => !expected.includes(id))) issues.push('/captions/shotId: unknown shot id');
    if (!hasReadableCaption(parsed.data.captions)) issues.push('/captions: at least one dialogue or subtitle line is required');
    issues.push(...captionCoverageIssues(expected, parsed.data.captions));
    issues.push(...stageDirectionIssues(request, parsed.data.captions));
  }
  if (!parsed.success || issues.length) throw new LlmSchemaError({ invalidOutput: output, issues, repairAllowed: false }, context);
  return parsed.data.captions;
}

function readUsage(raw: FalUsage | undefined): LlmUsage {
  const cost = raw?.cost;
  if (typeof cost !== 'number' || !Number.isSafeInteger(Math.ceil(cost * 1_000_000)) || cost < 0) throw new FalUsageCostError();
  const usage: LlmUsage = { costUsd: cost };
  const counts = {
    promptTokens: raw?.prompt_tokens,
    completionTokens: raw?.completion_tokens,
    totalTokens: raw?.total_tokens,
    reasoningTokens: raw?.completion_tokens_details?.reasoning_tokens ?? raw?.reasoning_tokens,
    cachedPromptTokens: raw?.prompt_tokens_details?.cached_tokens,
    cacheWriteTokens: raw?.prompt_tokens_details?.cache_write_tokens,
  };
  for (const key of Object.keys(counts) as Array<keyof typeof counts>) {
    const count = counts[key];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) usage[key] = count;
  }
  return usage;
}

export class FalLlmProvider implements GenerationProvider {
  readonly name = 'fal' as const;

  estimate(request: GenerationRequest) {
    if (request.kind === 'bible' || request.kind === 'script' || request.kind === 'shotList' || request.kind === 'captions') {
      if (request.kind === 'shotList') requiredShotCount(request.input.targetSeconds);
      const repair = 'repair' in request.input && Boolean(request.input.repair);
      return { usdMicros: modeledMaximum(routerInput(request)), model: WRITING_MODEL, operation: request.kind, repair };
    }
    throw new Error(`fal llm adapter does not support ${request.kind}`);
  }

  async submit(request: LlmRequest, options: { reservationId: string }): Promise<SubmittedGeneration> {
    if (!options.reservationId?.trim()) throw new Error('fal generation requires an active reservation');
    const input = routerInput(request);
    const client = getFalClient();
    const response = await falCall('submit', () => client.queue.submit(ENDPOINT, { input: input as never })) as unknown as { request_id: string };
    const requestId = response.request_id;
    if (typeof requestId !== 'string' || !requestId.trim()) throw new FalEnvelopeError('fal did not return a request id');
    return { provider: this.name, requestId, kind: request.kind, reservationId: options.reservationId, request };
  }

  async poll(submitted: SubmittedGeneration): Promise<GenerationStatus> {
    const response = await falCall('status', () => getFalClient().queue.status(ENDPOINT, { requestId: submitted.requestId, logs: true })) as unknown as FalStatus;
    if (response.status === 'COMPLETED') return { state: 'completed', progress: 1, logs: response.logs?.map((log) => log.message ?? String(log)) };
    if (response.status === 'IN_QUEUE') return { state: 'queued', logs: response.logs?.map((log) => log.message ?? String(log)) };
    if (response.status === 'IN_PROGRESS') return { state: 'running', logs: response.logs?.map((log) => log.message ?? String(log)) };
    return { state: 'failed', error: `fal request status: ${response.status}` };
  }

  async collect(submitted: SubmittedGeneration, status: GenerationStatus): Promise<GenerationResult> {
    if (status.state !== 'completed') throw new Error(status.error ?? 'fal generation is not complete');
    const result = await falCall('result', () => getFalClient().queue.result(ENDPOINT, { requestId: submitted.requestId })) as unknown as FalResult;
    const data = result.data;
    if (!data || data.partial === true) throw new FalEnvelopeError('fal returned a partial or missing result');
    if (data.error != null) throw new FalEnvelopeError(`fal returned an error: ${data.error}`);
    if (typeof data.output !== 'string') throw new FalEnvelopeError('fal returned no complete output');
    const usage = readUsage(data.usage);
    const actualUsdMicros = Math.ceil(usage.costUsd * 1_000_000);
    const request = submitted.request as LlmRequest;
    const context = { actualUsdMicros, providerRequestId: result.requestId ?? submitted.requestId, model: WRITING_MODEL, usage };
    if (request.kind === 'captions') {
      return { kind: 'captions', captions: parseCaptions(data.output, request, context), actualUsdMicros, model: WRITING_MODEL, providerRequestId: context.providerRequestId, usage };
    }
    const content = parseDocument(request.kind, data.output, !request.input.repair, request, context);
    return { kind: request.kind, content: content as never, actualUsdMicros, model: WRITING_MODEL, providerRequestId: context.providerRequestId, usage } as GenerationResult;
  }
}
