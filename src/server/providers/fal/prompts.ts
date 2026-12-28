import { Bible, Script, ShotList } from '../../../shared/schema/index.js';
import type { BibleInput, ScriptInput } from '../../../shared/schema/index.js';
import { z } from 'zod';

export const MODEL = 'openai/gpt-oss-20b';
export const ENDPOINT = 'openrouter/router';
export const PROMPT_CONFIG = {
  bible: { temperature: 0.5, maxTokens: 2400 },
  script: { temperature: 0.55, maxTokens: 2200 },
  shotList: { temperature: 0.4, maxTokens: 8000 },
} as const;

export const PROMPT_SCHEMAS = {
  bible: z.toJSONSchema(Bible),
  script: z.toJSONSchema(Script),
  shotList: z.toJSONSchema(ShotList),
} as const;
const bibleSchema = JSON.stringify(PROMPT_SCHEMAS.bible);
const scriptSchema = JSON.stringify(PROMPT_SCHEMAS.script);
const shotListSchema = JSON.stringify(PROMPT_SCHEMAS.shotList);

export class ShotListTargetError extends Error {
  readonly status = 422;

  constructor(targetSeconds: number) {
    super(`shot list targetSeconds ${targetSeconds} cannot fit 6-12 shots of 2-5 seconds`);
    this.name = 'ShotListTargetError';
  }
}

export function requiredShotCount(targetSeconds: number): { min: number; max: number; text: string } {
  const min = Math.max(6, Math.ceil(targetSeconds / 5));
  const max = Math.min(12, Math.floor(targetSeconds / 2));
  if (min > max) throw new ShotListTargetError(targetSeconds);
  return { min, max, text: min === max ? String(min) : `${min}-${max}` };
}

const systems = {
  bible: 'You are the story editor for a vertical microdrama studio. Return one JSON object only, with no markdown, commentary, or keys outside the supplied schema. Write concrete production facts, not generic advice. The series must be legible on a phone in 9:16, start from conflict, support short visual beats, and create repeatable reversals and withheld promises. Keep identity, wardrobe, location, and relationship facts stable enough for later image generation. Never invent a schema field.',
  script: 'You are a microdrama episode writer. Return one JSON object only, with no markdown, commentary, or extra keys. Obey the approved bible exactly. Write visual, shootable action and sparse phone-readable dialogue/captions. Begin at conflict, not setup. The hook must land in the first 3 seconds. Build short escalating visual beats and end on a paywall-style reveal, threat, reversal, humiliation, or romantic advance whose resolution is withheld. Never resolve the cliffhanger in this episode.',
  shotList: 'You are a vertical microdrama director and storyboard editor. Return one JSON object only, with no markdown, commentary, or extra keys. Convert the approved script into independently generatable 9:16 shots. Favor clear close and medium framing, simple blocking, one visible action per shot, stable screen direction, and low motion. Each imagePrompt must fully describe the target still. Each motionPrompt must describe motion only and must not redesign identity, wardrobe, location, lighting, or framing.',
} as const;

const users = {
  bible: (input: { logline: string; genre?: string; tropes?: string[]; targetSeconds: number }) => `Create a compact series bible for this microdrama.\n\nLogline: ${input.logline}\nGenre/trope hints: ${input.genre || input.tropes?.join(', ') || 'none'}\nTarget episode length: ${input.targetSeconds} seconds.\n\nRequirements:\n- visualRules.aspect is exactly "9:16".\n- define stable, visible identityRules and one canonical wardrobe description for each principal character.\n- express palette and lens/lighting guidance as non-empty string arrays in visualRules.palette and visualRules.lensLighting.\n- use reusable location slugs and character slugs.\n- the hook must land in the first 3 seconds, and the cliffhanger must withhold resolution.\n- promises must support a conflict-first opening, status reversals, and a paywall-style unresolved episode ending.\n- plan for 6-12 short shots of 2-5 seconds each.\n- keep the cast and locations small enough for this requested episode length.\n- output valid JSON matching this schema exactly:\n${bibleSchema}`,
  script: (input: { bible: BibleInput; targetSeconds: number }) => `Write one ${input.targetSeconds} second vertical microdrama episode from this approved bible.\n\nApproved bible JSON:\n${JSON.stringify(input.bible)}\n\nRequirements:\n- targetSeconds is exactly ${input.targetSeconds}, an integer.\n- beat 1 realizes hook.text immediately and can play within the first 3 seconds.\n- use 1-100 short visual beats; prefer 6-12.\n- omit optional dialogue and caption when unused; empty strings fail the schema.\n- use tag "hook" for hook and tag "cliffhanger" for cliffhanger.\n- the final beat realizes cliffhanger.text and cuts before resolution.\n- preserve identity, wardrobe, relationship, and location continuity.\n- output valid JSON matching this schema exactly:\n${scriptSchema}`,
  shotList: (input: { bible: BibleInput; script: ScriptInput; targetSeconds: number }) => `Create the ${input.targetSeconds} second production shot list from these approved documents.\n\nApproved bible JSON:\n${JSON.stringify(input.bible)}\n\nApproved script JSON:\n${JSON.stringify(input.script)}\n\nRequirements:\n- produce ${requiredShotCount(input.targetSeconds).text} shots in contiguous ordinal order.\n- every durationSeconds is an integer from 2 through 5; the sum must equal ${input.targetSeconds} seconds exactly.\n- shot 1 shows the conflict-first hook within its first 3 seconds.\n- the last shot is the unresolved paywall-style cliffhanger.\n- castSlugs and locationSlug must exist in the bible.\n- action is one visible, achievable action. preserve wardrobe, props, eyelines, screen direction, and location in continuityNotes.\n- subtitle is concise and phone-readable; omit optional dialogue and subtitle when unused.\n- imagePrompt describes a single 9:16 still with framing, named subjects, exact identity/wardrobe, action pose, location, palette, lens, and lighting. do not describe camera motion.\n- motionPrompt describes only subtle subject/camera motion; no cuts, new subjects, wardrobe changes, location changes, text, speech, or audio.\n- output valid JSON matching this schema exactly:\n${shotListSchema}`,
} as const;

const repairSystem = 'You repair JSON at a validation seam. Return one complete corrected JSON object only. No markdown, explanation, diff, or extra keys. Preserve valid creative content unless a listed issue or schema rule requires a change. Do not invent facts outside the source documents. This is the only repair attempt, so satisfy every issue and the full schema.';
type PromptInput = { logline: string; genre?: string; tropes?: string[]; targetSeconds: number; repair?: { invalidOutput: string; issues: string[] } } | { bible: BibleInput; targetSeconds: number; repair?: { invalidOutput: string; issues: string[] } } | { bible: BibleInput; script: ScriptInput; targetSeconds: number; repair?: { invalidOutput: string; issues: string[] } };
export function buildPrompt(kind: 'bible' | 'script' | 'shotList', input: unknown): { systemPrompt: string; prompt: string; temperature: number; maxTokens: number } {
  const config = PROMPT_CONFIG[kind];
  const value = input as PromptInput;
  const shotCount = kind === 'shotList' ? requiredShotCount(value.targetSeconds) : null;
  if (value.repair) {
    const source = kind === 'bible' ? null : kind === 'script' ? (value as { bible: BibleInput }).bible : { bible: (value as { bible: BibleInput }).bible, script: (value as { script: ScriptInput }).script };
    return { systemPrompt: repairSystem, temperature: 0, maxTokens: config.maxTokens, prompt: `Document kind: ${kind}\n${shotCount ? `\nShot count requirement:\n- produce ${shotCount.text} shots in contiguous ordinal order.\n` : ''}\nInvalid model output:\n${String(value.repair.invalidOutput).slice(0, 20_000)}\n\nValidation issues (JSON Pointer-like paths):\n${JSON.stringify(value.repair.issues).slice(0, 10_000)}\n\nAuthoritative source documents, if any:\n${source ? JSON.stringify(source) : 'none'}\n\nRequired JSON schema:\n${kind === 'bible' ? bibleSchema : kind === 'script' ? scriptSchema : shotListSchema}\n\nReturn the complete corrected object only.` };
  }
  return { systemPrompt: systems[kind], prompt: users[kind](value as never), temperature: config.temperature, maxTokens: config.maxTokens };
}
