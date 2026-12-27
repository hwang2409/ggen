import { describe, expect, it } from 'vitest';
import { Bible, Document, NewProject, Script, ShotList, type CreateProjectRequest } from '../src/shared/schema';
import { sampleBible, sampleScript, sampleShotList } from '../src/shared/schema/fixtures';

const minimumCreateProjectRequest: CreateProjectRequest = { logline: 'x' };
const clone = <T>(value:T):T => structuredClone(value);

describe('shared schemas', () => {
  it('types the minimum project request input', () => {
    expect(minimumCreateProjectRequest).toEqual({ logline: 'x' });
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
    const base={id:crypto.randomUUID(),projectId:crypto.randomUUID(),version:1,status:'draft',sourceDocumentId:null,createdAt:new Date().toISOString(),updatedAt:new Date().toISOString()};
    expect(() => Document.parse({...base,kind:'bible',content:{not:'a bible'}})).toThrow();
    expect(Document.parse({...base,kind:'script',content:sampleScript}).kind).toBe('script');
  });
});
