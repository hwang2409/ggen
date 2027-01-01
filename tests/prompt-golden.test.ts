import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { submit } = vi.hoisted(() => ({ submit: vi.fn() }));
vi.mock('dotenv', () => ({ default: { config: vi.fn() } }));
vi.mock('@fal-ai/client', () => ({ fal: { config: vi.fn(), queue: { submit, status: vi.fn(), result: vi.fn() } } }));

import { DriftCheckOutput, judgeDriftCheck, type DriftCheckSubject } from '../src/server/pipeline/drift-check';
import { resetFalClientForTests } from '../src/server/providers/fal/client';
import { keyframeRequestPrompt } from '../src/server/providers/fal/images';
import { motionPrompt } from '../src/server/providers/fal/video';
import { FalVisionProvider } from '../src/server/providers/fal/vision';
import type { GenerationRequest } from '../src/server/providers/types';
import { frameReferenceSlugs } from '../src/shared/prop-frame';
import { keyframeFixInstruction } from '../src/shared/keyframe-fix';
import type { ShotListShot } from '../src/shared/schema/index';
import { anime, kenji, later, shiori, shots, subjects, visualRules } from './support/propMoments';

/**
 * Every prompt a shot's prop states reach, for one fixed bible and shot set, written to one file: keyframe, end keyframe,
 * fix edit, clip, keyframe/end frame/clip check, wardrobe check, the finding text a check stores, and the edit prefill.
 * Paid evals tuned this text and old assets store the findings, so any change to this file is a prompt change.
 */
const asset = (id: string) => ({ assetId: id, localPath: `${id}.png` });
const references = (shot: ShotListShot, moment: 'opening' | 'closing') => frameReferenceSlugs(shot, subjects.props, moment).map(asset);

// a check output with every finding the judge writes: each action outcome is judged in its own output
const checkOutput = (subject: DriftCheckSubject, shot: ShotListShot, verdict: DriftCheckOutput['action']['verdict'], missing: string) => DriftCheckOutput.parse({
  action: { verdict, missing },
  cast: [{ slug: 'shiori', verdict: 'changed', note: 'braid is black' }, { slug: 'kenji', verdict: 'missing' }],
  props: (shot.propSlugs ?? []).flatMap((slug, index) => [
    { slug, verdict: (['wrong_state', 'changed', 'missing'] as const)[index % 3], note: index % 3 === 1 ? 'the paper is blue' : 'warm glow through the paper' },
    ...(index === 0 ? [{ slug, verdict: 'wrong_state', note: '' }] : []),
  ]),
  unexpected: [{ what: 'broom', first: subject === 'clip' ? 'middle' : 'keyframe' }, { what: 'the walking man', first: 'keyframe' }],
  early: [{ what: 'lit lantern', first: subject === 'clip' ? 'end' : 'keyframe' }, { what: 'a lit tallow candle', first: 'keyframe' }, { what: 'open cabin door', first: 'keyframe' }],
  sameAsStart: subject === 'end_keyframe',
});
const OUTCOMES = ['not_shown', 'staging_wrong', 'step_missing', 'unclear', 'minor_variation'] as const;

async function visionPrompt(request: GenerationRequest): Promise<string> {
  submit.mockClear();
  await new FalVisionProvider(async () => Buffer.from('strip'), async () => Buffer.from('still'), async () => [Buffer.from('a'), Buffer.from('b')]).submit(request, { reservationId: 'r' });
  const { input } = submit.mock.calls[0][1] as { input: { system_prompt: string; prompt: string } };
  return input.prompt;
}

async function shotPrompts(name: string, shot: ShotListShot): Promise<string[]> {
  const out: string[] = [];
  const section = (title: string, text: string) => out.push(`=== ${name} · ${title}\n${text}\n`);
  for (const [style, rules] of [['anime', anime], ['photoreal', visualRules]] as const) {
    section(`keyframe ${style}`, keyframeRequestPrompt({ shot, visualRules: rules, referenceAssets: references(shot, 'opening'), subjects }));
    if (shot.endState) section(`end keyframe ${style}`, keyframeRequestPrompt({ shot, visualRules: rules, referenceAssets: references(shot, 'closing'), subjects, end: { start: asset('start'), endState: shot.endState } }));
    section(`clip ${style}`, motionPrompt({ shot, durationSeconds: 3, mediaProfile: style, subjects }));
    if (shot.endState) section(`clip with end ${style}`, motionPrompt({ shot, durationSeconds: 3, mediaProfile: style, subjects, end: { ...asset('end'), endState: shot.endState } }));
  }
  section('keyframe check', await visionPrompt({ kind: 'keyframeCheck', input: { shot, subjects, later, keyframe: asset('key') } }));
  if (shot.endState) section('end keyframe check', await visionPrompt({ kind: 'keyframeCheck', input: { shot, subjects, later, keyframe: asset('end'), end: { start: asset('key'), endState: shot.endState } } }));
  section('clip check', await visionPrompt({ kind: 'clipCheck', input: { shot, subjects, later, keyframe: asset('key'), clip: asset('clip') } }));
  if (shot.castSlugs.length) {
    section('wardrobe check', await visionPrompt({ kind: 'wardrobeCheck', input: { shot, subjects, references: shot.castSlugs.map((slug) => ({ slug, ...asset(slug) })), clip: asset('clip') } }));
  }
  const subjectsOf = shot.endState ? (['keyframe', 'end_keyframe', 'clip'] as const) : (['keyframe', 'clip'] as const);
  for (const subject of subjectsOf) {
    const findings = OUTCOMES.flatMap((verdict) => [
      ...judgeDriftCheck(subject, checkOutput(subject, shot, verdict, 'the hand does not reach the lantern'), shot, subjects).findings,
      ...judgeDriftCheck(subject, checkOutput(subject, shot, verdict, ''), shot, subjects).findings.filter((finding) => finding.kind === 'action'),
    ]).filter((finding, index, all) => all.findIndex((other) => other.source === finding.source && other.text === finding.text) === index);
    section(`${subject} findings`, findings.map((finding) => `${finding.kind} ${finding.source}: ${finding.text}`).join('\n'));
    if (subject === 'clip') continue;
    const moment = subject === 'end_keyframe' ? 'closing' : 'opening';
    // each finding on its own, then all of them in one instruction (which the limit cuts)
    const fixes = findings.map((finding) => keyframeFixInstruction([finding], shot, [shiori, kenji], subjects.props, moment));
    section(`${subject} fix prefills`, fixes.join('\n'));
    const instruction = keyframeFixInstruction(findings, shot, [shiori, kenji], subjects.props, moment);
    section(`${subject} fix prefill`, instruction);
    section(`${subject} fix edit`, keyframeRequestPrompt({
      shot, visualRules: anime, referenceAssets: references(shot, moment), subjects,
      ...(moment === 'closing' ? { end: { start: asset('key'), endState: shot.endState! } } : {}),
      fix: { source: { ...asset('key'), version: 2 }, instruction },
    }));
  }
  return out;
}

beforeEach(() => {
  resetFalClientForTests();
  process.env.FAL_KEY = 'test';
  submit.mockResolvedValue({ request_id: 'check-1' });
});
afterEach(() => { vi.clearAllMocks(); });

describe('the prompts a shot sends, by prop moment', () => {
  it('stays byte-identical', async () => {
    // one shot at a time: each vision prompt is read from the one fal submit it makes
    const all: string[] = [];
    for (const [name, shot] of Object.entries(shots)) all.push(...await shotPrompts(name, shot));
    await expect(all.join('\n')).toMatchFileSnapshot('fixtures/prompt-golden.txt');
  });
});
