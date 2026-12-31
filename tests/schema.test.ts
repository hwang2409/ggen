import { describe, expect, it } from 'vitest';
import { Bible, CreateDocument, Document, Episode, EpisodeSummary, NewProject, Script, SeriesMemory, ShotList, StyleResolution, type CreateProjectRequest } from '../src/shared/schema';
import { PromoteConceptResponse } from '../src/shared/schema/concepts';
import { sampleBible, sampleScript, sampleShotList } from '../src/shared/schema/fixtures';

const minimumCreateProjectRequest: CreateProjectRequest = { logline: 'x' };
const clone = <T>(value:T):T => structuredClone(value);

describe('shared schemas', () => {
  it('types the minimum project request input', () => {
    expect(minimumCreateProjectRequest).toEqual({ logline: 'x' });
  });

  it('reads a stored anime brief without cast or world conventions', () => {
    const style = { mode: 'anime', status: 'resolved', reference: 'Cowboy Bebop', brief: {
      linework: 'Ink contours', shading: 'Flat cel fills', characterDesign: 'Mature proportions', framing: 'Intimate close-ups',
    } };
    const legacy = { ...sampleBible, visualRules: { ...sampleBible.visualRules, style } };
    expect(Bible.parse(legacy).visualRules.style).toEqual(style);
  });

  it('applies the same text limits to generated documents and edits', () => {
    const long = 'x'.repeat(2_800);
    const brief = Object.fromEntries([
      'linework', 'shading', 'characterDesign', 'framing', 'namingConventions', 'worldConventions', 'castConventions',
    ].map((key) => [key, long]));
    const resolution = { status: 'resolved', brief, avoidTerms: ['x'.repeat(61)] };
    const bible = { ...sampleBible, visualRules: { ...sampleBible.visualRules, style: { mode: 'anime', ...resolution } } };
    const script = { ...sampleScript, title: long };
    const shot = { ...sampleShotList.shots[0], framing: long, action: long, continuityNotes: long, imagePrompt: long, motionPrompt: long, dialogue: long, subtitle: long };
    const shotList = { shots: [shot, ...sampleShotList.shots.slice(1)] };
    expect(StyleResolution.safeParse(resolution).error?.issues.map(({ path }) => path)).toContainEqual(['brief', 'linework']);
    const id = '00000000-0000-4000-8000-000000000001';
    for (const edit of [{ kind: 'bible', content: bible }, { kind: 'script', episodeId: id, content: script }, { kind: 'shot_list', episodeId: id, content: shotList }]) {
      const at = '2026-01-01T00:00:00.000Z';
      const document = { episodeId: null, ...edit, id, projectId: id, version: 1, status: 'draft', sourceDocumentId: null, approvedAt: null, createdAt: at, updatedAt: at };
      expect(Document.safeParse(document).success).toBe(false);
      const result = CreateDocument.safeParse(edit);
      expect(result.error?.issues.map((issue) => issue.code)).toContain('too_big');
    }
  });

  it('takes an optional shot end position of at most 300 characters', () => {
    const withEnd = (endState?: string) => ShotList.safeParse({ shots: [{ ...sampleShotList.shots[0], endState }, ...sampleShotList.shots.slice(1)] });
    expect(withEnd("The ferry's bow points to starboard, clear of the gate.").data?.shots[0].endState).toBe("The ferry's bow points to starboard, clear of the gate.");
    expect(withEnd(undefined).success, 'omitted').toBe(true);
    expect(withEnd('x'.repeat(300)).success).toBe(true);
    expect(withEnd('').success, 'empty').toBe(false);
    expect(withEnd('   ').success, 'blank').toBe(false);
    expect(withEnd('x'.repeat(301)).error?.issues).toMatchObject([{ code: 'too_big', path: ['shots', 0, 'endState'] }]);
  });

  it('accepts the reusable microdrama fixtures', () => {
    expect(Bible.parse(sampleBible)).toEqual(sampleBible);
    expect(Script.parse(sampleScript)).toEqual(sampleScript);
    expect(ShotList.parse(sampleShotList)).toEqual(sampleShotList);
  });

  it('requires project and script targets between 12 and 60 seconds', () => {
    expect(NewProject.parse({ logline: 'x' }).targetSeconds).toBe(45);
    for (const targetSeconds of [11, 61]) {
      expect(() => NewProject.parse({ logline: 'x', targetSeconds })).toThrow();
      expect(() => Script.parse({ ...sampleScript, targetSeconds })).toThrow();
    }
    expect(() => NewProject.parse({ logline: 'x', targetSeconds: 12.5 })).toThrow();
  });

  it('rejects shot counts outside 6-12', () => {
    expect(() => ShotList.parse({shots:[]})).toThrow();
    expect(() => ShotList.parse({shots:Array.from({length:20},() => sampleShotList.shots[0])})).toThrow();
    expect(() => ShotList.parse({shots:[{...sampleShotList.shots[0], durationSeconds: 3.5}]})).toThrow();
  });

  it('rejects missing hook or cliffhanger', () => {
    const missingHook=clone(sampleScript) as Record<string,unknown>;
    delete missingHook.hook;
    const missingCliffhanger=clone(sampleScript) as Record<string,unknown>;
    delete missingCliffhanger.cliffhanger;
    expect(() => Script.parse(missingHook)).toThrow();
    expect(() => Script.parse(missingCliffhanger)).toThrow();
  });

  it('rejects unknown keys, empty strings, and missing tags at the llm boundary', () => {
    expect(() => Bible.parse({...sampleBible,unexpected:true})).toThrow();
    expect(() => Bible.parse({...sampleBible,characters:[{...sampleBible.characters[0],slug:'  '}]})).toThrow();
    expect(() => Script.parse({...sampleScript,hook:{text:'hook'}})).toThrow();
    expect(() => NewProject.parse({logline:'x',unexpected:true})).toThrow();
  });

  it('ties document content to its discriminant', () => {
    const base={id:crypto.randomUUID(),projectId:crypto.randomUUID(),version:1,status:'draft',sourceDocumentId:null,approvedAt:null,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
    expect(() => Document.parse({...base,episodeId:null,kind:'bible',content:{not:'a bible'}})).toThrow();
    expect(Document.parse({...base,episodeId:crypto.randomUUID(),kind:'script',content:sampleScript}).kind).toBe('script');
  });

  it('requires a promotion response to carry a whole project', () => {
    const at = '2026-01-01T00:00:00.000Z';
    const id = '00000000-0000-4000-8000-000000000001';
    const concept = { id, logline: 'x', tropes: [], hookSentence: null, castCount: null, locationCount: null, targetSeconds: 45, status: 'promoted', promotedProjectId: id,
      createdAt: at, updatedAt: at, estimatedFirstEpisodeUsdMicros: null, estimateBasis: null };
    const project = { id, latestEpisode: { id: crypto.randomUUID(), number: 1 }, title: 'x', logline: 'x', tropes: [], providerMode: 'mock', styleSeed: { mode: 'photoreal' }, targetSeconds: 45, status: 'active', createdAt: at, updatedAt: at };
    expect(PromoteConceptResponse.safeParse({ concept, project }).success).toBe(true);
    expect(PromoteConceptResponse.safeParse({ concept, project: { id } }).success, 'a partial project is refused').toBe(false);
  });

  it('parses scripts with and without question, payoff, and memory, and validates Episode/SeriesMemory schemas', () => {
    expect(Script.parse(sampleScript)).toEqual(sampleScript);
    const extended = {
      ...sampleScript,
      question: 'Will Ava escape the rooftop?',
      payoff: { text: 'Ava leaps across the alley and escapes.', tag: 'payoff' },
      memory: {
        happened: ['Ava escaped with the ledger.'],
        openThreads: ['Who tipped off the guards?'],
        stateChanges: [{ slug: 'ava', state: 'On the run with proof.' }],
      },
    };
    expect(Script.parse(extended)).toEqual(extended);
    expect(() => Script.parse({ ...extended, memory: { happened: [], openThreads: [], stateChanges: [] } })).toThrow();
    expect(() => Script.parse({ ...extended, memory: { happened: ['a', 'b', 'c', 'd'], openThreads: [], stateChanges: [] } })).toThrow();
    expect(() => Script.parse({ ...extended, memory: { happened: ['a'], openThreads: ['1', '2', '3', '4', '5', '6', '7'], stateChanges: [] } })).toThrow();
    expect(() => Script.parse({ ...extended, memory: { happened: ['a'], openThreads: [], stateChanges: [], extra: true } })).toThrow();

    const now = '2026-12-30T00:00:00.000Z';
    const ep = { id: crypto.randomUUID(), projectId: crypto.randomUUID(), number: 2, memoryDigest: null, createdAt: now, updatedAt: now };
    expect(Episode.parse(ep)).toEqual(ep);
    expect(EpisodeSummary.parse({ id: ep.id, number: 2, stage: 'story', reached: 'cast', episodeReady: false, continuityChanged: true, scriptApproved: true, castReady: false }).continuityChanged).toBe(true);
    expect(SeriesMemory.parse({ episodes: [{ number: 1, title: 'Pilot' }], openThreads: [], characterState: { ava: 'Alert.' }, previousCliffhanger: null }).episodes).toHaveLength(1);
  });
});
