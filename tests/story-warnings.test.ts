import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/server/index.js';
import { openDatabase } from '../src/server/db/index.js';
import { scriptStoryWarnings, shotStoryWarnings } from '../src/server/pipeline/story-warnings.js';
import {
  CreateDocumentResponse,
  CreateEpisodeResponse,
  CreateProjectResponse,
  ListDocumentsResponse,
  type BibleInput,
  type ScriptInput,
  type ShotListInput,
} from '../src/shared/schema/index.js';
import { serve } from './support/listen.js';

const bible: BibleInput = {
  premise: 'Ava finds a secret.',
  genre: 'thriller',
  tropes: ['secret'],
  visualRules: { aspect: '9:16', palette: ['red'], lensLighting: ['close lens'] },
  characters: [{ slug: 'ava', name: 'Ava', role: 'detective', description: 'sharp', wardrobe: 'black coat', identityRules: ['short hair'] }],
  props: [],
  relationships: ['Ava and Nora are estranged sisters fighting over the estate.'],
  locations: [{ slug: 'station', name: 'station', description: 'empty' }],
  promises: [],
  continuityNotes: [],
};

const script: ScriptInput = {
  title: 'last door',
  targetSeconds: 48,
  question: 'Who left the note for Ava?',
  hook: { text: 'Ava finds the note.', tag: 'hook' },
  beats: [{ visual: 'Ava opens the door.' }],
  payoff: { text: 'Ava nods.', tag: 'payoff' },
  cliffhanger: { text: 'The door opens on Ava.', tag: 'cliffhanger' },
};

const shots: ShotListInput = {
  shots: Array.from({ length: 12 }, (_, index) => ({
    ordinal: index + 1,
    durationSeconds: index === 0 ? 2 : index < 3 ? 5 : 4,
    castSlugs: ['ava'],
    locationSlug: 'station',
    framing: 'close',
    action: index === 11 ? 'Ava opens the door.' : `Ava moves ${index + 1}.`,
    continuityNotes: 'same coat',
    imagePrompt: 'Ava in a station.',
    motionPrompt: 'Ava turns.',
    propSlugs: [],
    ...(index === 0 ? { subtitle: 'The note is mine.' } : index === 11 ? { subtitle: 'The door opens on Ava.' } : {}),
  })),
};

const cleanup: string[] = [];
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((entry) => fsp.rm(entry, { recursive: true, force: true })));
});

describe('story warnings', () => {
  it('warns when the script omits all bible characters and the premise names none', () => {
    const unnamedPremiseBible = { ...bible, premise: 'A secret comes to light.' };
    const withAva = { ...script, beats: [{ visual: 'Ava finds the note and learns the secret.' }, { visual: 'The door opens on Ava.' }] };
    for (const [name, accepted] of [['Ava', true], ['A stranger', false]] as const) {
      const candidate = JSON.parse(JSON.stringify(withAva).replaceAll('Ava', name)) as ScriptInput;
      const warnings = scriptStoryWarnings(candidate, unnamedPremiseBible);
      if (accepted) expect(warnings).toEqual([]);
      else expect(warnings).toEqual(['Check that the script follows the premise character and central conflict.']);
    }
  });

  it.each([
    ['CJK paraphrases', '小林', 'xiaolin', '小林发现秘密。', '小林发现秘密。', '小林翻出家族秘密。', '秘密被揭示。', '直播中公开这个秘密。'],
    ['English inflections', 'Ava', 'ava', bible.premise, 'Ava uncovers a secret.', 'Ava digs up the secrets.', 'Rumors spread.', 'The whispers spread.'],
  ])('grounds hook and cliffhanger beats using %s', (_label, name, slug, premise, hook, first, cliffhanger, last) => {
    const candidate: ScriptInput = {
      ...script,
      hook: { ...script.hook, text: hook },
      beats: [{ visual: first }, { visual: last }],
      cliffhanger: { ...script.cliffhanger, text: cliffhanger },
    };
    const groundedBible: BibleInput = { ...bible, premise, characters: [{ ...bible.characters[0], name, slug }] };
    expect(scriptStoryWarnings(candidate, groundedBible)).toEqual([]);
  });

  it.each([
    ['Ava', 'ava', bible.premise, 'Ava waits.'],
    ['欧阳娜娜', 'nana', '欧阳娜娜发现秘密。', '欧阳娜娜。'],
  ])('warns for correctly named %s when the central conflict is absent', (name, slug, premise, text) => {
    const candidate: ScriptInput = {
      ...script,
      hook: { ...script.hook, text },
      beats: [{ visual: text }],
      payoff: { text, tag: 'payoff' },
      cliffhanger: { ...script.cliffhanger, text },
    };
    const groundedBible: BibleInput = { ...bible, premise, characters: [{ ...bible.characters[0], name, slug }] };
    expect(scriptStoryWarnings(candidate, groundedBible)).toEqual(['Check that the script follows the premise character and central conflict.']);
  });

  it.each([
    ['omits the premise character and conflict', { ...script, hook: { text: 'A stranger enters.', tag: 'hook' }, beats: [{ visual: 'A stranger enters.' }, { visual: 'A stranger waits.' }], payoff: { text: 'A stranger nods.', tag: 'payoff' }, cliffhanger: { text: 'A stranger leaves.', tag: 'cliffhanger' } }, 'Check that the script follows the premise character and central conflict.'],
    ['does not stage the hook in shot 1', { ...script, beats: [{ visual: 'Ava walks through the station.' }, { visual: 'The door opens on Ava.' }], cliffhanger: { text: 'The door opens on Ava.', tag: 'cliffhanger' } }, 'Check that the first beat delivers the hook.'],
    ['repeats an interior beat', { ...script, beats: [{ visual: 'Ava finds the note.' }, { visual: 'Ava waits.' }, { visual: 'Ava waits.' }, { visual: 'Ava opens the door.' }], cliffhanger: { text: 'Ava opens the door.', tag: 'cliffhanger' } }, 'Some middle beats repeat. Check that the conflict builds.'],
    ['moves the cliffhanger off the final shot', { ...script, beats: [{ visual: 'Ava finds the note.' }, { visual: 'The door opens on Ava.' }, { visual: 'Ava waits.' }], cliffhanger: { text: 'The door opens on Ava.', tag: 'cliffhanger' } }, 'Check that the final beat leaves the cliffhanger unresolved.'],
  ])('warns on a script that %s', (_case, candidate, issue) => {
    expect(scriptStoryWarnings(candidate, bible)).toEqual([issue]);
  });

  it('accepts unicode and inflected grounding in shot lists', () => {
    const groundedBible: BibleInput = { ...bible, characters: [{ ...bible.characters[0], name: '小林', slug: 'xiaolin' }] };
    const groundedScript: ScriptInput = { ...script, hook: { text: '小林发现秘密。', tag: 'hook' }, cliffhanger: { text: '秘密被揭示。', tag: 'cliffhanger' }, targetSeconds: 12 };
    const groundedShots: ShotListInput = {
      shots: Array.from({ length: 6 }, (_, index) => ({
        ...shots.shots[index],
        castSlugs: ['xiaolin'],
        ordinal: index + 1,
        durationSeconds: 2,
        action: index === 0 ? '小林发现秘密。' : index === 5 ? '秘密被揭示。' : `小林移动${index + 1}`,
        subtitle: index === 0 || index === 5 ? '秘密' : undefined,
      })),
    };
    expect(shotStoryWarnings(groundedShots, groundedBible, groundedScript)).toEqual([]);

    const inflectedScript: ScriptInput = { ...script, hook: { text: 'Ava uncovers a secret.', tag: 'hook' }, cliffhanger: { text: 'The secret is revealed.', tag: 'cliffhanger' }, targetSeconds: 12 };
    const inflectedShots: ShotListInput = {
      shots: groundedShots.shots.map((shot, index) => ({
        ...shot,
        castSlugs: ['ava'],
        action: index === 0 ? 'Ava uncovered a secret.' : index === 5 ? 'The secret was revealed.' : `Ava moved ${index + 1}`,
        subtitle: index === 0 || index === 5 ? 'The secret.' : undefined,
      })),
    };
    expect(shotStoryWarnings(inflectedShots, bible, inflectedScript)).toEqual([]);
  });

  it('accepts a shot list when hook and cliffhanger contain only names and stopwords', () => {
    const nameOnlyScript: ScriptInput = { ...script, hook: { ...script.hook, text: 'Ava and her.' }, cliffhanger: { ...script.cliffhanger, text: 'For Ava.' } };
    expect(shotStoryWarnings(shots, bible, nameOnlyScript)).toEqual([]);
  });

  it('warns on a shot list that does not stage the approved hook', () => {
    const candidate: ShotListInput = { ...shots, shots: shots.shots.map((shot, i) => (i === 0 ? { ...shot, subtitle: 'Ava waits.' } : shot)) };
    expect(shotStoryWarnings(candidate, bible, script)).toEqual(['Check that the first shot delivers the approved hook.']);
  });

  it('warns on repeated interior action or dialogue', () => {
    const candidate: ShotListInput = { ...shots, shots: shots.shots.map((shot, i) => (i === 2 ? { ...shot, action: shots.shots[1].action } : shot)) };
    expect(shotStoryWarnings(candidate, bible, script)).toEqual(['Some middle shots repeat the same action or line.']);
  });

  it('warns on a final shot that does not stage and caption the approved cliffhanger', () => {
    const candidate: ShotListInput = { ...shots, shots: shots.shots.map((shot, i) => (i === shots.shots.length - 1 ? { ...shot, action: 'Ava waits.', subtitle: 'Stay here.' } : shot)) };
    expect(shotStoryWarnings(candidate, bible, script)).toEqual(['Check that the final shot and caption deliver the approved cliffhanger.']);
  });

  it('stores E2 on a hand-edited episode-2 script containing recap language via POST /documents', async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-story-warnings-'));
    cleanup.push(directory);
    const db = openDatabase(path.join(directory, 'db.sqlite'));
    const server = await serve(createApp({ db, assetsRoot: path.join(directory, 'assets') }));
    const base = `${server.url}/api`;
    const req = (route: string, init?: RequestInit) =>
      fetch(`${base}${route}`, { ...init, headers: { 'content-type': 'application/json', ...init?.headers } });
    try {
      const project = CreateProjectResponse.parse(await (await req('/projects', { method: 'POST', body: JSON.stringify({ logline: 'Ava finds a secret.' }) })).json());
      const bibleDoc = CreateDocumentResponse.parse(await (await req(`/projects/${project.id}/documents`, {
        method: 'POST',
        body: JSON.stringify({ kind: 'bible', content: bible }),
      })).json());
      expect((await req(`/documents/${bibleDoc.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'approved' }) })).status).toBe(200);

      const ep1Script: ScriptInput = {
        title: 'Episode 1',
        targetSeconds: 45,
        question: 'Who forged the ledger?',
        hook: { text: 'Ava finds the secret note.', tag: 'hook' },
        beats: [
          { visual: 'Ava finds the secret note on the counter.', caption: 'Ava finds the secret note.' },
          { visual: 'Ava uncovers the forged ledger in the drawer.', dialogue: 'Ava: My sister signed this.' },
          { visual: 'The station vault clicks open behind Ava.', caption: 'The vault opens with the missing will.' },
        ],
        payoff: { text: 'Ava proves her sister forged the ledger.', tag: 'payoff' },
        cliffhanger: { text: 'The vault opens with the missing will.', tag: 'cliffhanger' },
        memory: {
          happened: ['Ava proved her sister forged the ledger.'],
          openThreads: ['Who emptied the vault before Ava arrived?'],
          stateChanges: [{ slug: 'ava', state: 'holds the forged ledger' }],
        },
      };
      const ep1Doc = CreateDocumentResponse.parse(await (await req(`/projects/${project.id}/documents`, {
        method: 'POST',
        body: JSON.stringify({ kind: 'script', episodeId: project.latestEpisode.id, content: ep1Script }),
      })).json());
      expect((await req(`/documents/${ep1Doc.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'approved' }) })).status).toBe(200);

      const ep2 = CreateEpisodeResponse.parse(await (await req(`/projects/${project.id}/episodes`, { method: 'POST' })).json());
      expect(ep2.number).toBe(2);

      const ep2Script: ScriptInput = {
        title: 'Episode 2',
        targetSeconds: 45,
        question: 'Can Ava recover the missing will from the vault?',
        hook: { text: 'Ava confronts her sister over the missing will.', tag: 'hook' },
        beats: [
          { visual: 'Ava confronts her sister inside the open vault over the missing will.', dialogue: 'Previously, you hid the secret ledger from me.' },
          { visual: 'Ava snatches the signed copy from the safe before the alarm sounds.', caption: 'The will is in her hands.' },
          { visual: 'A shadow blocks the station exit holding the estate deed.', caption: 'A stranger holds the real estate deed.' },
        ],
        payoff: { text: 'Ava recovers the missing will from the vault.', tag: 'payoff' },
        cliffhanger: { text: 'A stranger holds the real estate deed.', tag: 'cliffhanger' },
      };
      const createRes = await req(`/projects/${project.id}/documents`, {
        method: 'POST',
        body: JSON.stringify({ kind: 'script', episodeId: ep2.id, content: ep2Script }),
      });
      expect(createRes.status).toBe(201);
      const created = CreateDocumentResponse.parse(await createRes.json());
      expect(created.storyWarnings).toEqual(['Remove recap lines; show the situation inside the scene.']);

      const listed = ListDocumentsResponse.parse(await (await req(`/projects/${project.id}/documents?episode=2&kind=script`)).json());
      expect(listed).toHaveLength(1);
      expect(listed[0].storyWarnings).toEqual(['Remove recap lines; show the situation inside the scene.']);
    } finally {
      await server.close();
      db.close();
    }
  });
});
