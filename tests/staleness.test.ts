import { createDocumentRepository, createProjectRepository } from '../src/server/db/repositories';
import { finalizeAssetSourceCurrency, isAssetSourceCurrent, shotFingerprint } from '../src/server/pipeline/staleness';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { serve } from './support/listen.js';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createApp, createDefaultWorker, createGenerationRuntime } from '../src/server';
import { createAssetStorage } from '../src/server/assets/storage';
import { openDatabase } from '../src/server/db';
import { AssetKind, referenceSlugs, shotAssetImpactFingerprint, type Asset, type BibleInput, type Character, type Document, type ListedShot, type Shot, type ShotListShot, type StalenessImpact } from '../src/shared/schema';
import { styleFromSeed } from '../src/shared/style';
import { shotViews } from '../src/shared/progress';
import type { Production } from '../src/client/data/production';
import { sampleBible, sampleScript, sampleShotList } from '../src/shared/schema/fixtures';

const cleanup: string[] = [];
const staleTimestamp = '2026-01-01T00:00:00.000Z';
afterEach(async () => {
  await Promise.all(cleanup.splice(0).map((entry) => fsp.rm(entry, { recursive: true, force: true })));
});

async function setup() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ggen-staleness-'));
  cleanup.push(directory);
  const db = openDatabase(path.join(directory, 'db.sqlite'));
  const assetsRoot = path.join(directory, 'assets');
  const generation = createGenerationRuntime(createAssetStorage(db, assetsRoot));
  const worker = createDefaultWorker(db, generation);
  const server = await serve(createApp({ db, assetsRoot, generation }));
  const base = `${server.url}/api`;
  const request = (route: string, init?: RequestInit) => fetch(`${base}${route}`, {
    ...init,
    headers: { 'content-type': 'application/json', ...init?.headers },
  });
  const close = async () => {
    await server.close();
    db.close();
  };
  return { db, assetsRoot, request, close, worker };
}

const bible = {
  ...sampleBible,
  characters: [
    sampleBible.characters[0],
    { ...sampleBible.characters[0], slug: 'ben', name: 'Ben', role: 'suspect' },
  ],
};
const shotList = {
  shots: Array.from({ length: 7 }, (_, index) => ({
    ...sampleShotList.shots[0],
    ordinal: index + 1,
    durationSeconds: index % 2 === 0 ? 3 : 4,
    castSlugs: [index === 1 ? 'ben' : 'ava'],
    action: `action ${index + 1}`,
  })),
};

/** The fixture's shots as the editor sends them: with the stable keys the first approval gave them, matched here by their first position. */
const keyed = (fixture: Fixture, shots: typeof shotList.shots) => shots.map((shot) => ({
  ...shot,
  shotKey: (fixture.db.prepare('SELECT shot_key FROM shots WHERE id = ?').get(fixture.shots.find((row) => row.ordinal === shot.ordinal)!.id) as { shot_key: string }).shot_key,
}));

/** The impact preview request: it reads only, and carries the candidate in its body. */
const impactRequest = (body: object): RequestInit => ({ method: 'POST', body: JSON.stringify(body) });

type Fixture = Awaited<ReturnType<typeof createFixture>>;

async function createFixture(content = bible, list = shotList) {
  const app = await setup();
  const json = async <T>(route: string, init?: RequestInit) => {
    const response = await app.request(route, init);
    expect(response.status, `${init?.method ?? 'GET'} ${route}`).toBeLessThan(300);
    return await response.json() as T;
  };
  const postDocument = (projectId: string, kind: string, content: unknown) => json<Document>(`/projects/${projectId}/documents`, {
    method: 'POST',
    body: JSON.stringify({ kind, content, ...(kind === 'bible' ? {} : { episodeId: createProjectRepository(app.db).get(projectId)!.latestEpisode.id }) }),
  });
  const approveDocument = (id: string) => json<Document>(`/documents/${id}/status`, {
    method: 'PATCH',
    body: JSON.stringify({ status: 'approved' }),
  });
  const project = await json<{ id: string; latestEpisode: { id: string } }>('/projects', {
    method: 'POST',
    body: JSON.stringify({ logline: 'A detective learns the suspect is family.' }),
  });
  const firstBible = (content as BibleInput).visualRules.style?.reference
    ? createDocumentRepository(app.db).create(project.id, { kind: 'bible', content })
    : await postDocument(project.id, 'bible', content);
  await approveDocument(firstBible.id);
  const characters = await json<Character[]>(`/projects/${project.id}/characters`);
  expect(characters.map(({ slug }) => slug)).toEqual(['ava', 'ben', ...content.props.map(({ slug }) => slug)]);
  const script = await postDocument(project.id, 'script', sampleScript);
  await approveDocument(script.id);
  const firstShotList = await postDocument(project.id, 'shot_list', list);
  await approveDocument(firstShotList.id);
  const shots = await json<Shot[]>(`/projects/${project.id}/shots?episode=1`);
  expect(shots).toHaveLength(7);
  expect(shots.every(({ durationSeconds }) => Number.isInteger(durationSeconds))).toBe(true);

  const storage = createAssetStorage(app.db, app.assetsRoot);
  const characterRefs = new Map<string, Asset>();
  for (const character of characters) {
    const asset = await storage.put(Buffer.from(character.slug), {
      projectId: project.id,
      characterId: character.id,
      kind: 'character_ref',
      mime: 'image/png',
      provider: 'mock',
    });
    characterRefs.set(character.slug, asset);
    await json(`/characters/${character.id}/approved-asset`, {
      method: 'PATCH',
      body: JSON.stringify({ assetId: asset.id }),
    });
  }
  const keyframes = new Map<number, Asset>();
  const clips = new Map<number, Asset>();
  for (const shot of shots) {
    const keyframe = await storage.put(Buffer.from(`keyframe ${shot.ordinal}`), {
      projectId: project.id,
      shotId: shot.id,
      kind: 'keyframe',
      mime: 'image/png',
      provider: 'mock',
      metadata: { referenceAssetIds: referenceSlugs(shot.content as ShotListShot).map((slug) => characterRefs.get(slug)!.id) },
    });
    keyframes.set(shot.ordinal, keyframe);
    await json(`/shots/${shot.id}/approved-keyframe`, {
      method: 'PATCH',
      body: JSON.stringify({ assetId: keyframe.id }),
    });
    const clip = await storage.put(Buffer.from(`clip ${shot.ordinal}`), {
      projectId: project.id,
      shotId: shot.id,
      kind: 'clip',
      mime: 'video/mp4',
      provider: 'mock',
      metadata: { sourceAssetId: keyframe.id },
    });
    clips.set(shot.ordinal, clip);
    await json(`/shots/${shot.id}/approved-clip`, {
      method: 'PATCH',
      body: JSON.stringify({ assetId: clip.id }),
    });
  }
  const episode = await storage.put(Buffer.from('episode'), {
    projectId: project.id,
    episodeId: project.latestEpisode.id, kind: 'episode',
    mime: 'video/mp4',
    provider: 'mock',
  });
  app.db.prepare('UPDATE documents SET status = CASE kind WHEN \'bible\' THEN CASE id WHEN ? THEN \'approved\' ELSE \'draft\' END WHEN \'script\' THEN CASE id WHEN ? THEN \'approved\' ELSE \'draft\' END WHEN \'shot_list\' THEN CASE id WHEN ? THEN \'approved\' ELSE \'draft\' END END WHERE project_id = ?')
    .run(firstBible.id, script.id, firstShotList.id, project.id);
  app.db.prepare('UPDATE characters SET stale_at = NULL WHERE project_id = ?').run(project.id);
  app.db.prepare('UPDATE shots SET stale_at = NULL WHERE project_id = ?').run(project.id);
  app.db.prepare('UPDATE assets SET stale_at = NULL WHERE project_id = ?').run(project.id);

  return {
    ...app,
    json,
    postDocument,
    approveDocument,
    project,
    firstBible,
    script,
    firstShotList,
    characters,
    shots,
    characterRefs,
    keyframes,
    clips,
    episode,
    storage,
  };
}

async function staleState(fixture: Fixture) {
  const documents = await fixture.json<Document[]>(`/projects/${fixture.project.id}/documents?episode=1`);
  const characters = await fixture.json<Character[]>(`/projects/${fixture.project.id}/characters`);
  const shots = await fixture.json<Shot[]>(`/projects/${fixture.project.id}/shots?episode=1`);
  const assets = await fixture.json<Asset[]>(`/projects/${fixture.project.id}/assets?episode=1`);
  const byAsset = new Map(assets.map((asset) => [asset.id, asset]));
  const byCharacter = new Map(characters.map((character) => [character.slug, character]));
  const byShot = new Map(shots.map((shot) => [shot.ordinal, shot]));
  return {
    scriptDocuments: documents.filter(({ kind }) => kind === 'script').map(({ status }) => status),
    shotListDocuments: documents.filter(({ kind }) => kind === 'shot_list').map(({ status }) => status),
    avaCharacter: byCharacter.get('ava')?.staleAt !== null,
    benCharacter: byCharacter.get('ben')?.staleAt !== null,
    avaRef: byAsset.get(fixture.characterRefs.get('ava')!.id)?.staleAt !== null,
    benRef: byAsset.get(fixture.characterRefs.get('ben')!.id)?.staleAt !== null,
    shots: Array.from({ length: 7 }, (_, index) => byShot.get(index + 1)?.staleAt !== null),
    keyframes: Array.from({ length: 7 }, (_, index) => byAsset.get(fixture.keyframes.get(index + 1)!.id)?.staleAt !== null),
    clips: Array.from({ length: 7 }, (_, index) => byAsset.get(fixture.clips.get(index + 1)!.id)?.staleAt !== null),
    episode: byAsset.get(fixture.episode.id)?.staleAt !== null,
  };
}

const fresh = {
  scriptDocuments: ['approved'],
  shotListDocuments: ['approved'],
  avaCharacter: false,
  benCharacter: false,
  avaRef: false,
  benRef: false,
  shots: [false, false, false, false, false, false, false],
  keyframes: [false, false, false, false, false, false, false],
  clips: [false, false, false, false, false, false, false],
  episode: false,
};

describe('approved artifact staleness table', () => {
  const rows: Array<{
    name: string;
    change: (fixture: Fixture) => Promise<void>;
    expected: typeof fresh;
  }> = [
    {
      name: 'a new draft document changes nothing',
      change: async (fixture) => {
        await fixture.postDocument(fixture.project.id, 'bible', { ...bible, premise: 'draft only' });
      },
      expected: fresh,
    },
    {
      name: 'bible approval stales dependent documents, changed character refs, every shot output, and the episode',
      change: async (fixture) => {
        const document = await fixture.postDocument(fixture.project.id, 'bible', {
          ...bible,
          characters: [{ ...bible.characters[0], description: 'changed card' }],
        });
        await fixture.approveDocument(document.id);
      },
      expected: {
        scriptDocuments: ['stale'],
        shotListDocuments: ['stale'],
        avaCharacter: true,
        benCharacter: true,
        avaRef: true,
        // ben leaves the guide: his row retires and his reference goes stale
        benRef: true,
        shots: [true, true, true, true, true, true, true],
        keyframes: [true, true, true, true, true, true, true],
        clips: [true, true, true, true, true, true, true],
        episode: true,
      },
    },
    {
      name: 'script approval leaves characters alone and stales the shot list, every shot output, and the episode',
      change: async (fixture) => {
        const document = await fixture.postDocument(fixture.project.id, 'script', { ...sampleScript, title: 'Changed script' });
        await fixture.approveDocument(document.id);
      },
      expected: {
        ...fresh,
        scriptDocuments: ['draft', 'approved'],
        shotListDocuments: ['stale'],
        shots: [true, true, true, true, true, true, true],
        keyframes: [true, true, true, true, true, true, true],
        clips: [true, true, true, true, true, true, true],
        episode: true,
      },
    },
    {
      name: 'shot list approval stales only changed and removed shot outputs plus the episode',
      change: async (fixture) => {
        const document = await fixture.postDocument(fixture.project.id, 'shot_list', {
          shots: keyed(fixture, shotList.shots.slice(0, 6)).map((shot) => shot.ordinal === 1 ? { ...shot, action: 'changed action' } : shot),
        });
        await fixture.approveDocument(document.id);
      },
      expected: {
        ...fresh,
        shotListDocuments: ['draft', 'approved'],
        // shot 07 leaves the list (not listed), and its frames are retired with it, not stale
        shots: [true, false, false, false, false, false, true],
        keyframes: [true, false, false, false, false, false, false],
        clips: [true, false, false, false, false, false, false],
        episode: true,
      },
    },
    {
      name: 'character reference approval clears itself and stales only cast shot assets plus the episode',
      change: async (fixture) => {
        const ava = fixture.characters.find(({ slug }) => slug === 'ava')!;
        const asset = await fixture.storage.put(Buffer.from('new ava'), { projectId: fixture.project.id, characterId: ava.id, kind: 'character_ref', mime: 'image/png', provider: 'mock' });
        fixture.db.prepare('UPDATE characters SET stale_at = ? WHERE id = ?').run(new Date().toISOString(), ava.id);
        await fixture.json(`/characters/${ava.id}/approved-asset`, { method: 'PATCH', body: JSON.stringify({ assetId: asset.id }) });
        expect((await fixture.json<Character[]>(`/projects/${fixture.project.id}/characters`)).find(({ id }) => id === ava.id)?.staleAt).toBeNull();
        expect((await fixture.json<Asset[]>(`/projects/${fixture.project.id}/assets?episode=1`)).find(({ id }) => id === asset.id)?.staleAt).toBeNull();
      },
      expected: {
        ...fresh,
        keyframes: [true, false, true, true, true, true, true],
        clips: [true, false, true, true, true, true, true],
        episode: true,
      },
    },
    {
      name: 'keyframe approval clears itself and stales only that shot clips plus the episode',
      change: async (fixture) => {
        const shot = fixture.shots.find(({ ordinal }) => ordinal === 1)!;
        const referenceAssetIds = (shot.content as { castSlugs: string[] }).castSlugs.map((slug) => fixture.characterRefs.get(slug)!.id);
        const asset = await fixture.storage.put(Buffer.from('new keyframe'), {
          projectId: fixture.project.id, shotId: shot.id, kind: 'keyframe', mime: 'image/png', provider: 'mock', metadata: { referenceAssetIds },
        });
        fixture.db.prepare('UPDATE shots SET stale_at = ? WHERE id = ?').run(new Date().toISOString(), shot.id);
        await fixture.json(`/shots/${shot.id}/approved-keyframe`, { method: 'PATCH', body: JSON.stringify({ assetId: asset.id }) });
        expect((await fixture.json<Shot[]>(`/projects/${fixture.project.id}/shots?episode=1`)).find(({ id }) => id === shot.id)?.staleAt).toBeNull();
        expect((await fixture.json<Asset[]>(`/projects/${fixture.project.id}/assets?episode=1`)).find(({ id }) => id === asset.id)?.staleAt).toBeNull();
      },
      expected: { ...fresh, clips: [true, false, false, false, false, false, false], episode: true },
    },
    {
      name: 'clip approval clears itself and stales only the episode',
      change: async (fixture) => {
        const shot = fixture.shots.find(({ ordinal }) => ordinal === 1)!;
        const asset = await fixture.storage.put(Buffer.from('new clip'), {
          projectId: fixture.project.id, shotId: shot.id, kind: 'clip', mime: 'video/mp4', provider: 'mock',
          metadata: { sourceAssetId: fixture.keyframes.get(shot.ordinal)!.id },
        });
        fixture.db.prepare('UPDATE shots SET stale_at = ? WHERE id = ?').run(new Date().toISOString(), shot.id);
        await fixture.json(`/shots/${shot.id}/approved-clip`, { method: 'PATCH', body: JSON.stringify({ assetId: asset.id }) });
        expect((await fixture.json<Shot[]>(`/projects/${fixture.project.id}/shots?episode=1`)).find(({ id }) => id === shot.id)?.staleAt).toBeNull();
        expect((await fixture.json<Asset[]>(`/projects/${fixture.project.id}/assets?episode=1`)).find(({ id }) => id === asset.id)?.staleAt).toBeNull();
      },
      expected: { ...fresh, episode: true },
    },
  ];

  for (const row of rows) {
    it(row.name, async () => {
      const fixture = await createFixture();
      try {
        const countsBefore = {
          documents: fixture.db.prepare('SELECT count(*) AS count FROM documents').get() as { count: number },
          characters: fixture.db.prepare('SELECT count(*) AS count FROM characters').get() as { count: number },
          shots: fixture.db.prepare('SELECT count(*) AS count FROM shots').get() as { count: number },
          assets: fixture.db.prepare('SELECT count(*) AS count FROM assets').get() as { count: number },
        };
        await row.change(fixture);
        expect(await staleState(fixture), row.name).toEqual(row.expected);
        expect((fixture.db.prepare('SELECT count(*) AS count FROM documents').get() as { count: number }).count).toBeGreaterThanOrEqual(countsBefore.documents.count);
        expect((fixture.db.prepare('SELECT count(*) AS count FROM characters').get() as { count: number }).count).toBe(countsBefore.characters.count);
        expect((fixture.db.prepare('SELECT count(*) AS count FROM shots').get() as { count: number }).count).toBe(countsBefore.shots.count);
        expect((fixture.db.prepare('SELECT count(*) AS count FROM assets').get() as { count: number }).count).toBeGreaterThanOrEqual(countsBefore.assets.count);
      } finally {
        await fixture.close();
      }
    }, 20_000);
  }
});

describe('approval compare-and-set precondition', () => {
  const cases = [
    {
      name: 'character reference', route: (id: string) => `/characters/${id}/approved-asset`,
      id: (fixture: Fixture) => fixture.characters[0].id, current: (fixture: Fixture) => fixture.characterRefs.get('ava')!,
      createAlternate: async (fixture: Fixture) => fixture.storage.put(Buffer.from('alternate reference'), { projectId: fixture.project.id, characterId: fixture.characters[0].id, kind: 'character_ref', mime: 'image/png', provider: 'mock' }),
      reset: (fixture: Fixture, id: string) => fixture.db.prepare('UPDATE characters SET approved_asset_id = NULL WHERE id = ?').run(id),
      read: (fixture: Fixture, id: string) => (fixture.db.prepare('SELECT approved_asset_id AS value FROM characters WHERE id = ?').get(id) as { value: string | null }).value,
    },
    {
      name: 'shot keyframe', route: (id: string) => `/shots/${id}/approved-keyframe`,
      id: (fixture: Fixture) => fixture.shots[0].id, current: (fixture: Fixture) => fixture.keyframes.get(1)!,
      createAlternate: async (fixture: Fixture) => fixture.storage.put(Buffer.from('alternate keyframe'), { projectId: fixture.project.id, shotId: fixture.shots[0].id, kind: 'keyframe', mime: 'image/png', provider: 'mock', metadata: { referenceAssetIds: [fixture.characterRefs.get('ava')!.id] } }),
      reset: (fixture: Fixture, id: string) => fixture.db.prepare('UPDATE shots SET approved_keyframe_asset_id = NULL WHERE id = ?').run(id),
      read: (fixture: Fixture, id: string) => (fixture.db.prepare('SELECT approved_keyframe_asset_id AS value FROM shots WHERE id = ?').get(id) as { value: string | null }).value,
    },
    {
      name: 'shot clip', route: (id: string) => `/shots/${id}/approved-clip`,
      id: (fixture: Fixture) => fixture.shots[0].id, current: (fixture: Fixture) => fixture.clips.get(1)!,
      createAlternate: async (fixture: Fixture) => fixture.storage.put(Buffer.from('alternate clip'), { projectId: fixture.project.id, shotId: fixture.shots[0].id, kind: 'clip', mime: 'video/mp4', provider: 'mock', metadata: { sourceAssetId: fixture.keyframes.get(1)!.id } }),
      reset: (fixture: Fixture, id: string) => fixture.db.prepare('UPDATE shots SET approved_clip_asset_id = NULL WHERE id = ?').run(id),
      read: (fixture: Fixture, id: string) => (fixture.db.prepare('SELECT approved_clip_asset_id AS value FROM shots WHERE id = ?').get(id) as { value: string | null }).value,
    },
  ] as const;

  it.each(cases)('$name enforces the optional expected approval id and keeps absent behavior', async (entry) => {
    const fixture = await createFixture();
    try {
      const id = entry.id(fixture); const current = entry.current(fixture); const alternate = await entry.createAlternate(fixture); entry.reset(fixture, id);
      const first = await fixture.request(entry.route(id), { method: 'PATCH', body: JSON.stringify({ assetId: current.id, expectedApprovedId: null }) });
      expect(first.status).toBe(200);
      const conflict = await fixture.request(entry.route(id), { method: 'PATCH', body: JSON.stringify({ assetId: alternate.id, expectedApprovedId: null }) });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toEqual({ error: 'approval changed', currentApprovedId: current.id });
      expect(entry.read(fixture, id)).toBe(current.id);
      const matching = await fixture.request(entry.route(id), { method: 'PATCH', body: JSON.stringify({ assetId: alternate.id, expectedApprovedId: current.id }) });
      expect(matching.status).toBe(200); expect(entry.read(fixture, id)).toBe(alternate.id);
      const absent = await fixture.request(entry.route(id), { method: 'PATCH', body: JSON.stringify({ assetId: current.id }) });
      expect(absent.status).toBe(200); expect(entry.read(fixture, id)).toBe(current.id);
    } finally { await fixture.close(); }
  });

  it.each(cases)('$name gives stale source precedence over an approval mismatch without writing', async (entry) => {
    const fixture = await createFixture();
    try {
      const id = entry.id(fixture); const current = entry.current(fixture); const alternate = await entry.createAlternate(fixture);
      fixture.db.prepare('UPDATE assets SET stale_at = ? WHERE id = ?').run(new Date().toISOString(), alternate.id);
      const response = await fixture.request(entry.route(id), { method: 'PATCH', body: JSON.stringify({ assetId: alternate.id, expectedApprovedId: null }) });
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'asset source is no longer current' });
      expect(entry.read(fixture, id)).toBe(current.id);
      expect((fixture.db.prepare('SELECT stale_at FROM assets WHERE id = ?').get(alternate.id) as { stale_at: string | null }).stale_at).not.toBeNull();
    } finally { await fixture.close(); }
  });
});

function staleIds(fixture: Fixture) {
  const ids = (sql: string, ...params: string[]) =>
    (fixture.db.prepare(sql).all(fixture.project.id, ...params) as { id: string }[]).map(({ id }) => id);
  return {
    documents: ids("SELECT id FROM documents WHERE project_id = ? AND status = 'stale' ORDER BY id"),
    characters: ids('SELECT id FROM characters WHERE project_id = ? AND stale_at IS NOT NULL ORDER BY id'),
    shots: ids('SELECT id FROM shots WHERE project_id = ? AND stale_at IS NOT NULL ORDER BY id'),
    assets: Object.fromEntries(AssetKind.options.map((kind) => [
      kind, ids('SELECT id FROM assets WHERE project_id = ? AND kind = ? AND stale_at IS NOT NULL ORDER BY id', kind),
    ])),
    retired: {
      characters: ids('SELECT id FROM characters WHERE project_id = ? AND retired_at IS NOT NULL ORDER BY id'),
      shots: ids('SELECT id FROM shots WHERE project_id = ? AND retired_at IS NOT NULL ORDER BY id'),
    },
  };
}

function expectImpact(fixture: Fixture, before: ReturnType<typeof staleIds>, preview: StalenessImpact) {
  const after = staleIds(fixture);
  const newlyStale = (previous: string[], current: string[]) => {
    const ids = current.filter((id) => !previous.includes(id));
    return { ids, count: ids.length };
  };
  const actual = {
    documents: newlyStale(before.documents, after.documents),
    characters: newlyStale(before.characters, after.characters),
    shots: newlyStale(before.shots, after.shots),
    assets: Object.fromEntries(Object.entries(after.assets).map(([kind, ids]) => [kind, newlyStale(before.assets[kind], ids)])),
    retired: { characters: newlyStale(before.retired.characters, after.retired.characters), shots: newlyStale(before.retired.shots, after.retired.shots) },
  };
  const sorted = ({ count, ids }: { count: number; ids: string[] }) => ({ count, ids: [...ids].sort() });
  // the write also marks the older versions the preview lists as history; they are written, never counted
  const withHistory = (current: { ids: string[] }, history: string[], among: string[]) => {
    const ids = [...current.ids, ...history.filter((id) => among.includes(id))];
    return { count: ids.length, ids: ids.sort() };
  };
  const allAssets = Object.values(actual.assets).flatMap(({ ids }) => ids);
  expect({
    documents: withHistory(preview.stale.documents, preview.history.documents, actual.documents.ids),
    characters: sorted(preview.stale.characters),
    shots: sorted(preview.stale.shots),
    assets: Object.fromEntries(Object.entries(preview.stale.assets).map(([kind, value]) => [kind, withHistory(value, preview.history.assets, actual.assets[kind].ids)])),
    retired: { characters: sorted(preview.retired.characters), shots: sorted(preview.retired.shots) },
  }).toEqual(actual);
  expect(new Set([...preview.history.documents, ...preview.history.assets]).size, 'every history id the preview lists is written stale')
    .toBe([...preview.history.documents.filter((id) => actual.documents.ids.includes(id)), ...preview.history.assets.filter((id) => allAssets.includes(id))].length);
}

describe('staleness impact planning', () => {
  it('keeps a shot fingerprint across caption text edits and changes it for a visual edit', () => {
    const shot = { ...sampleShotList.shots[0], dialogue: 'You lied.', subtitle: 'You lied.' };
    expect(shotFingerprint({ ...shot, dialogue: 'You lied to me.' }), 'a dialogue rewrite keeps keyframes and clips current').toBe(shotFingerprint(shot));
    expect(shotFingerprint({ ...shot, subtitle: 'You lied to me.' }), 'a subtitle rewrite keeps keyframes and clips current').toBe(shotFingerprint(shot));
    expect(shotFingerprint({ ...shot, action: 'changed action' })).not.toBe(shotFingerprint(shot));
    expect(shotFingerprint({ ...shot, endState: 'Ava ends at the door.' }), 'an end position feeds no start keyframe or plain clip').toBe(shotFingerprint(shot));
  });

  it('stales no keyframe, clip, or cut when an approved shot list changes only an end position', async () => {
    const fixture = await createFixture();
    try {
      const edited = { shots: shotList.shots.map((shot, index) => index === 2 ? { ...shot, endState: 'Ava ends at the far door, facing the camera.' } : shot) };
      const candidate = await fixture.postDocument(fixture.project.id, 'shot_list', edited);
      const before = staleIds(fixture);
      const impact = await fixture.json<StalenessImpact>(`/projects/${fixture.project.id}/impact`, impactRequest({ documentId: candidate.id }));
      await fixture.approveDocument(candidate.id);
      expectImpact(fixture, before, impact);
      expect(impact.stale.shots).toEqual({ count: 0, ids: [] });
      expect(impact.stale.assets.keyframe).toEqual({ count: 0, ids: [] });
      expect(impact.stale.assets.clip).toEqual({ count: 0, ids: [] });
      expect(impact.stale.assets.episode).toEqual({ count: 0, ids: [] });
      expect(staleIds(fixture), 'nothing is written stale').toEqual(before);
      const shot = (await fixture.json<Shot[]>(`/projects/${fixture.project.id}/shots?episode=1`)).find(({ ordinal }) => ordinal === 3)!;
      expect(shot.content).toMatchObject({ endState: 'Ava ends at the far door, facing the camera.' });
    } finally {
      await fixture.close();
    }
  });

  it('applies exactly the style-only redraft preview without touching approved story documents', async () => {
    const fixture = await createFixture();
    try {
      const { project, json } = fixture;
      const { jobId } = await json<{ jobId: string }>(`/projects/${project.id}/style-draft`, {
        method: 'POST', body: JSON.stringify({ mode: 'anime', reference: 'Cowboy Bebop' }),
      });
      expect(await fixture.worker.runOnce()).toBe(true);
      expect(await json(`/jobs/${jobId}`)).toMatchObject({ status: 'complete', reservedUsdMicros: 0 });
      const candidate = createDocumentRepository(fixture.db).list(project.id, project.latestEpisode.id, 'bible').at(-1)!;
      if (candidate.kind !== 'bible' || fixture.firstBible.kind !== 'bible') throw new Error('expected bibles');
      const { style, ...rules } = candidate.content.visualRules;
      expect(style).toMatchObject({ reference: 'Cowboy Bebop', status: 'resolved' });
      expect({ ...candidate.content, visualRules: rules }).toEqual(fixture.firstBible.content);
      const before = staleIds(fixture);
      const preview = await json<StalenessImpact>(`/projects/${project.id}/impact`, impactRequest({ documentId: candidate.id }));
      expect(preview.stale.documents.ids).toEqual([]);
      expect(preview.stale.assets.character_ref.count).toBe(fixture.characterRefs.size);
      expect(preview.stale.assets.keyframe.count).toBe(fixture.keyframes.size);
      expect(preview.stale.assets.clip.count).toBe(fixture.clips.size);
      expect(preview.stale.assets.episode.ids).toEqual([fixture.episode.id]);
      expect(staleIds(fixture)).toEqual(before);
      await fixture.approveDocument(candidate.id);
      expectImpact(fixture, before, preview);
      const documents = createDocumentRepository(fixture.db);
      expect(documents.get(fixture.script.id)).toMatchObject({ status: 'approved', content: fixture.script.content });
      expect(documents.get(fixture.firstShotList.id)).toMatchObject({ status: 'approved', content: fixture.firstShotList.content });
    } finally { await fixture.close(); }
  });

  it.each(['brief', 'story conventions only', 'title', 'exact no-op', 'cast and brief'] as const)('matches bible approval for a %s edit', async (edit) => {
    const style = styleFromSeed({ mode: 'anime', reference: 'Cowboy Bebop' });
    const approved = {
      ...bible,
      props: [{ slug: 'watch', name: 'Watch', description: 'Brass case with a blue dial' }],
      visualRules: { ...bible.visualRules, style },
    };
    const fixture = await createFixture(approved);
    try {
      const styleChanged = edit === 'brief' || edit === 'cast and brief';
      const castChanged = edit === 'cast and brief';
      const content = {
        ...approved,
        characters: castChanged ? [{ ...approved.characters[0], wardrobe: 'green coat' }, approved.characters[1]] : approved.characters,
        visualRules: { ...approved.visualRules, style: {
          ...style,
          ...(styleChanged ? { brief: { ...style.brief!, characterDesign: 'Angular features and tall silhouettes.' } } : {}),
          ...(edit === 'story conventions only' ? { brief: { ...style.brief!, worldConventions: 'Near-future orbital stations.' } } : {}),
          ...(edit === 'title' ? { reference: 'Current title' } : {}),
        } },
      };
      const candidate = edit === 'title'
        ? createDocumentRepository(fixture.db).create(fixture.project.id, { kind: 'bible', content })
        : await fixture.postDocument(fixture.project.id, 'bible', content);
      const before = staleIds(fixture);
      const impact = await fixture.json<StalenessImpact>(`/projects/${fixture.project.id}/impact`, impactRequest({ documentId: candidate.id }));
      expect(staleIds(fixture)).toEqual(before);
      const ids = (assets: Map<unknown, Asset>) => [...assets.values()].map(({ id }) => id).sort();
      expect(impact.stale.assets.character_ref.ids).toEqual(styleChanged ? ids(fixture.characterRefs) : []);
      expect(impact.stale.assets.keyframe.ids).toEqual(styleChanged ? ids(fixture.keyframes) : []);
      expect(impact.stale.assets.clip.ids).toEqual(styleChanged ? ids(fixture.clips) : []);
      expect(impact.stale.assets.episode.ids).toEqual(styleChanged ? [fixture.episode.id] : []);
      expect(impact.stale.assets.subtitle.ids).toEqual([]);
      expect(impact.stale.documents.ids).toEqual(castChanged ? [fixture.script.id, fixture.firstShotList.id].sort() : []);
      expect(impact.stale.characters.ids).toEqual(castChanged ? [fixture.characters[0].id] : []);
      expect(impact.stale.shots.ids).toEqual(castChanged ? fixture.shots.filter(({ ordinal }) => ordinal !== 2).map(({ id }) => id) : []);
      await fixture.approveDocument(candidate.id);
      expectImpact(fixture, before, impact);
    } finally {
      await fixture.close();
    }
  });

  it('keeps approved references current when their stored prompts still include the series palette', async () => {
    const visualRules = { aspect: '9:16' as const, palette: ['mustard yellow'], lensLighting: ['soft light'] };
    const lamp = { slug: 'lamp', name: 'Lamp', description: 'A brass lantern', neutralAppearance: 'A compact brass case' };
    const fixture = await createFixture({ ...bible, visualRules, props: [lamp] });
    try {
      // Use the fingerprint persisted before the prompt change, not a fresh fingerprint from the code under test.
      const legacyFingerprint = '{"mode":"photoreal","palette":["mustard yellow"],"lensLighting":["soft light"]}';
      for (const slug of ['ava', 'lamp']) {
        const asset = fixture.characterRefs.get(slug)!;
        fixture.db.prepare(`UPDATE assets SET prompt = ?, metadata_json = json_set(metadata_json, '$.styleFingerprint', ?) WHERE id = ?`)
          .run('Canonical reference. Palette mustard yellow; soft light.', legacyFingerprint, asset.id);
        expect(finalizeAssetSourceCurrency(fixture.db, asset.id), slug).toBe(true);
        const subject = fixture.db.prepare('SELECT approved_asset_id FROM characters WHERE id = ?').get(asset.characterId);
        expect(subject).toEqual({ approved_asset_id: asset.id });
      }
    } finally {
      await fixture.close();
    }
  });

  it('stales only the edited prop reference and its dependents when neutral appearance changes', async () => {
    const watch = { slug: 'watch', name: 'Watch', description: 'A watch conceals a message.', neutralAppearance: 'Brass case, blue dial' };
    const lamp = { slug: 'lamp', name: 'Lamp', description: 'A brass lantern' };
    const content = { ...bible, props: [watch, lamp] };
    const fixture = await createFixture(content, {
      shots: shotList.shots.map((shot) => ({ ...shot, propSlugs: shot.ordinal === 1 ? ['watch'] : ['lamp'] })),
    });
    try {
      const candidate = await fixture.postDocument(fixture.project.id, 'bible', {
        ...content, props: [{ ...watch, neutralAppearance: 'Steel case, cream dial' }, lamp],
      });
      await fixture.approveDocument(candidate.id);
      expect(staleIds(fixture)).toEqual({
        documents: [fixture.script.id, fixture.firstShotList.id].sort(),
        characters: [fixture.characters.find(({ slug }) => slug === 'watch')!.id],
        shots: [fixture.shots.find(({ ordinal }) => ordinal === 1)!.id],
        assets: {
          character_ref: [fixture.characterRefs.get('watch')!.id],
          keyframe: [fixture.keyframes.get(1)!.id],
          end_keyframe: [],
          clip: [fixture.clips.get(1)!.id],
          episode: [fixture.episode.id],
          subtitle: [],
        },
        retired: { characters: [], shots: [] },
      });
    } finally {
      await fixture.close();
    }
  });

  it('matches bible approval when an already-stale character has a fresh reference', async () => {
    const fixture = await createFixture();
    try {
      const [ava, ben] = fixture.characters;
      fixture.db.prepare('UPDATE characters SET stale_at = ? WHERE id = ?').run(staleTimestamp, ava.id);
      const candidate = await fixture.postDocument(fixture.project.id, 'bible', {
        ...bible,
        characters: [{ ...bible.characters[0], description: 'changed card' }],
      });
      const before = staleIds(fixture);
      const impact = await fixture.json<StalenessImpact>(`/projects/${fixture.project.id}/impact`, impactRequest({ documentId: candidate.id }));
      expect(impact.stale.characters, 'a character that leaves is retired, not stale').toEqual({ count: 0, ids: [] });
      expect(impact.retired.characters, 'ben leaves the bible').toEqual({ count: 1, ids: [ben.id] });
      await fixture.approveDocument(candidate.id);
      expectImpact(fixture, before, impact);
      expect((await fixture.json<Character[]>(`/projects/${fixture.project.id}/characters`)).map(({ slug }) => slug), 'a retired character is not listed').toEqual(['ava', ...bible.props.map(({ slug }) => slug)]);
    } finally {
      await fixture.close();
    }
  });

  it('never counts a fresh reference of a retired character as current', async () => {
    const fixture = await createFixture();
    try {
      const [ava, ben] = fixture.characters;
      expect(isAssetSourceCurrent(fixture.db, fixture.characterRefs.get('ben')!.id), 'a listed character keeps its fresh reference').toBe(true);
      // the race: ben leaves the bible while his reference is still publishing, so nothing staled it
      fixture.db.prepare('UPDATE characters SET retired_at = ? WHERE id = ?').run(staleTimestamp, ben.id);
      expect(isAssetSourceCurrent(fixture.db, fixture.characterRefs.get('ben')!.id), 'a retired character\'s reference is not current').toBe(false);
      expect(isAssetSourceCurrent(fixture.db, fixture.characterRefs.get(ava.slug)!.id)).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it('matches shot-list approval when an already-stale changed shot has fresh outputs', async () => {
    const fixture = await createFixture();
    try {
      fixture.db.prepare('UPDATE shots SET stale_at = ? WHERE id = ?').run(staleTimestamp, fixture.shots[0].id);
      const candidate = await fixture.postDocument(fixture.project.id, 'shot_list', {
        shots: shotList.shots.slice(0, 6).map((shot) => shot.ordinal === 1 ? { ...shot, action: 'changed action' } : shot),
      });
      const before = staleIds(fixture);
      const impact = await fixture.json<StalenessImpact>(`/projects/${fixture.project.id}/impact`, impactRequest({ documentId: candidate.id }));
      await fixture.approveDocument(candidate.id);
      expectImpact(fixture, before, impact);
    } finally {
      await fixture.close();
    }
  });

  it('matches approval through shot removal, a script change, and a returning shot while listing only current shots', async () => {
    const fixture = await createFixture();
    try {
      const { project, json } = fixture;
      const approveWithPreview = async (kind: 'script' | 'shot_list', content: unknown) => {
        const candidate = await fixture.postDocument(project.id, kind, content);
        const before = staleIds(fixture);
        const impact = await json<StalenessImpact>(`/projects/${project.id}/impact`, impactRequest({ documentId: candidate.id }));
        await fixture.approveDocument(candidate.id);
        expectImpact(fixture, before, impact);
        return impact;
      };
      const listed = async () => (await json<Shot[]>(`/projects/${project.id}/shots?episode=1`)).map((shot) => ({ ordinal: shot.ordinal, stale: shot.staleAt !== null }));
      const removed = fixture.shots[6];

      const removal = await approveWithPreview('shot_list', { shots: keyed(fixture, shotList.shots.slice(0, 6)) });
      expect(removal.stale.shots.ids, 'the removed shot is retired, not stale').toEqual([]);
      expect(removal.retired.shots.ids, 'only the removed shot leaves').toEqual([removed.id]);
      expect(removal.stale.assets.clip.ids, 'its clip leaves with it, nothing goes stale').toEqual([]);
      expect(await listed(), 'a retired shot is not listed').toEqual(fixture.shots.slice(0, 6).map(({ ordinal }) => ({ ordinal, stale: false })));

      const script = await approveWithPreview('script', { ...sampleScript, title: 'script v2' });
      expect([...script.stale.shots.ids].sort(), 'a script change stales only listed shots').toEqual(fixture.shots.slice(0, 6).map(({ id }) => id).sort());
      expect(await listed(), 'stale shots stay in the list until regenerated').toEqual(fixture.shots.slice(0, 6).map(({ ordinal }) => ({ ordinal, stale: true })));

      const removedWhileStale = await approveWithPreview('shot_list', { shots: keyed(fixture, [...shotList.shots.slice(0, 5), shotList.shots[6]]) });
      expect(removedWhileStale.stale.shots.ids, 'the removed shot 06 was already stale; shot 07 comes back with frames that went stale meanwhile').toEqual([removed.id]);
      expect(removedWhileStale.retired.shots.ids, 'the preview names the already-stale shot that leaves').toEqual([fixture.shots[5].id]);

      const returning = await approveWithPreview('shot_list', { shots: keyed(fixture, shotList.shots) });
      expect(returning.stale.assets.episode.ids, 'the episode was already stale').toEqual([]);
      expect(await listed(), 'a returning ordinal reuses its row and still needs regeneration').toEqual(fixture.shots.map(({ ordinal }) => ({ ordinal, stale: true })));
      expect((await json<Shot[]>(`/projects/${project.id}/shots?episode=1`)).at(-1)!.id).toBe(removed.id);
    } finally {
      await fixture.close();
    }
  });

  it('names what each impacted row is: a removed prop is a prop, and a removed middle shot keeps the other shots current', async () => {
    const fixture = await createFixture({ ...bible, props: [{ slug: 'watch', name: 'Watch', description: 'Brass case with a blue dial' }] });
    try {
      const { project, json } = fixture;
      const watch = fixture.characters.find(({ slug }) => slug === 'watch')!;
      const withoutProp = await fixture.postDocument(project.id, 'bible', { ...bible, props: [] });
      const propImpact = await json<StalenessImpact>(`/projects/${project.id}/impact`, impactRequest({ documentId: withoutProp.id }));
      expect(propImpact.retired.characters.ids).toEqual([watch.id]);
      expect(propImpact.subjects?.[watch.id], 'the impact says the retired row is a prop').toEqual({ kind: 'prop', name: 'Watch' });

      const third = fixture.shots[2];
      const candidate = await fixture.postDocument(project.id, 'shot_list', { shots: keyed(fixture, shotList.shots.filter(({ ordinal }) => ordinal !== 3)) });
      const before = staleIds(fixture);
      const shotImpact = await json<StalenessImpact>(`/projects/${project.id}/impact`, impactRequest({ documentId: candidate.id }));
      expect(shotImpact.retired.shots.ids, 'only shot 03 leaves').toEqual([third.id]);
      expect(shotImpact.stale.shots.ids, 'the shots around the removed one stay current, and the removed one is retired, not stale').toEqual([]);
      expect(shotImpact.subjects?.[third.id], 'the impact names the retired shot').toEqual({ kind: 'shot', ordinal: 3, episode: 1 });
      await fixture.approveDocument(candidate.id);
      expectImpact(fixture, before, shotImpact);
    } finally {
      await fixture.close();
    }
  });

  it('gives a new shot at a retired ordinal its own row, so the board shows no frame of the retired shot', async () => {
    const fixture = await createFixture();
    try {
      const { project, json } = fixture;
      const approveWithPreview = async (shots: typeof shotList.shots) => {
        const candidate = await fixture.postDocument(project.id, 'shot_list', { shots });
        const before = staleIds(fixture);
        const impact = await json<StalenessImpact>(`/projects/${project.id}/impact`, impactRequest({ documentId: candidate.id }));
        await fixture.approveDocument(candidate.id);
        expectImpact(fixture, before, impact);
      };
      const board = async () => shotViews({
        shots: await json<ListedShot[]>(`/projects/${project.id}/shots?episode=1`),
        assets: await json<Asset[]>(`/projects/${project.id}/assets?episode=1`),
        characters: [],
        jobs: [],
      } as unknown as Production);
      const retired = fixture.shots[2];
      await approveWithPreview(keyed(fixture, shotList.shots.filter(({ ordinal }) => ordinal !== 3)));
      // "Add after" shot 02 takes the free ordinal 3 with new content
      await approveWithPreview([...keyed(fixture, shotList.shots.slice(0, 2)), { ...shotList.shots[2], action: 'a new shot' }, ...keyed(fixture, shotList.shots.slice(3))]);
      const added = (await board()).find(({ shot }) => (shot.content as { action?: string }).action === 'a new shot')!;
      expect({ keyframe: added.keyframe?.id ?? null, clip: added.clip?.id ?? null, approvedKeyframe: added.shot.approvedKeyframeAssetId }, 'the board shows no frame or clip of the retired shot')
        .toEqual({ keyframe: null, clip: null, approvedKeyframe: null });
      expect(added.shot.id, 'the new shot does not take the retired row').not.toBe(retired.id);
      expect(added.clipCurrent, 'the server does not count the retired shot\'s clip for the new shot').toBe(false);
      expect((await board()).filter(({ shot }) => shot.ordinal !== 3).every(({ clipCurrent }) => clipCurrent), 'untouched shots keep their current clips').toBe(true);
      expect((await board()).map(({ shot }) => shot.ordinal), 'one board card per ordinal').toEqual(shotList.shots.map(({ ordinal }) => ordinal));

      // the same shot coming back unchanged reuses its retired row and frames, current again: nothing to regenerate
      const kept = fixture.shots[3];
      await approveWithPreview(keyed(fixture, shotList.shots.filter(({ ordinal }) => ordinal !== 4)));
      await approveWithPreview([...keyed(fixture, shotList.shots.slice(0, 2)), { ...shotList.shots[2], action: 'a new shot' }, ...keyed(fixture, shotList.shots.slice(3))]);
      const returned = (await board()).find(({ shot }) => shot.ordinal === 4)!;
      expect({ id: returned.shot.id, keyframe: returned.keyframe?.id, stale: returned.stale }, 'a returning unchanged shot keeps its row and frame, current')
        .toEqual({ id: kept.id, keyframe: fixture.keyframes.get(4)!.id, stale: false });
      expect(returned.clipCurrent, 'a returning unchanged shot\'s clip is current again').toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it('keeps the approval time of a version that a newer approval replaced', async () => {
    const fixture = await createFixture();
    try {
      const { project, json } = fixture;
      const first = (await json<Document[]>(`/projects/${project.id}/documents?episode=1`)).find((d) => d.kind === 'script' && d.version === 1)!;
      expect(first.approvedAt, 'an approved version says when it was approved').toBe(first.updatedAt);
      const second = await fixture.postDocument(project.id, 'script', { ...sampleScript, title: 'script v2' });
      await fixture.approveDocument(second.id);
      const [v1, v2] = (await json<Document[]>(`/projects/${project.id}/documents?episode=1`)).filter((d) => d.kind === 'script');
      expect(v1.status).toBe('draft');
      expect(v1.approvedAt, 'the replaced version keeps its own approval time').toBe(first.approvedAt);
      expect(v2.approvedAt).toBe(v2.updatedAt);
    } finally {
      await fixture.close();
    }
  });

  it('previews the exact script approval impact without changing database rows', async () => {
    const fixture = await createFixture();
    try {
      const candidate = await fixture.postDocument(fixture.project.id, 'script', { ...sampleScript, title: 'planned script' });
      const beforeStale = staleIds(fixture);
      const before = {
        documents: fixture.db.prepare('SELECT id, status, updated_at FROM documents').all(),
        characters: fixture.db.prepare('SELECT id, stale_at, updated_at FROM characters').all(),
        shots: fixture.db.prepare('SELECT id, stale_at, updated_at FROM shots').all(),
        assets: fixture.db.prepare('SELECT id, stale_at FROM assets').all(),
      };
      const response = await fixture.request(`/projects/${fixture.project.id}/impact`, impactRequest({ documentId: candidate.id }));
      expect(response.status).toBe(200);
      const impact = await response.json() as StalenessImpact;
      expect(impact.stale.documents).toEqual({ count: 1, ids: [fixture.firstShotList.id] });
      expect(impact.stale.shots).toEqual({ count: 7, ids: fixture.shots.map(({ id }) => id) });
      expect([...impact.stale.assets.keyframe.ids].sort()).toEqual(fixture.shots.map(({ ordinal }) => fixture.keyframes.get(ordinal)!.id).sort());
      expect([...impact.stale.assets.clip.ids].sort()).toEqual(fixture.shots.map(({ ordinal }) => fixture.clips.get(ordinal)!.id).sort());
      expect(impact.stale.assets.episode).toEqual({ count: 1, ids: [fixture.episode.id] });
      expect(impact.episodeHasPath).toBe(true);
      expect({
        documents: fixture.db.prepare('SELECT id, status, updated_at FROM documents').all(),
        characters: fixture.db.prepare('SELECT id, stale_at, updated_at FROM characters').all(),
        shots: fixture.db.prepare('SELECT id, stale_at, updated_at FROM shots').all(),
        assets: fixture.db.prepare('SELECT id, stale_at FROM assets').all(),
      }).toEqual(before);
      await fixture.approveDocument(candidate.id);
      expectImpact(fixture, beforeStale, impact);
    } finally {
      await fixture.close();
    }
  });

  it('plans the exact unsaved document candidate without writing it', async () => {
    const fixture = await createFixture();
    try {
      const bibleCandidate = { ...bible, characters: bible.characters.map((character, index) => index === 0 ? { ...character, role: 'changed only in preview' } : character) };
      const bibleResponse = await fixture.request(`/projects/${fixture.project.id}/impact`, impactRequest({ documentId: fixture.firstBible.id, content: bibleCandidate }));
      expect(bibleResponse.status).toBe(200);
      const bibleImpact = await bibleResponse.json() as { stale: { characters: { count: number; ids: string[] } } };
      expect(bibleImpact.stale.characters).toEqual({ count: 1, ids: [fixture.characters[0].id] });

      const shotCandidate = { ...shotList, shots: keyed(fixture, shotList.shots).map((shot, index) => index === 0 ? { ...shot, action: 'changed only in preview' } : shot) };
      const shotResponse = await fixture.request(`/projects/${fixture.project.id}/impact`, impactRequest({ documentId: fixture.firstShotList.id, content: shotCandidate }));
      expect(shotResponse.status).toBe(200);
      const shotImpact = await shotResponse.json() as StalenessImpact;
      expect(shotImpact.stale.shots).toEqual({ count: 1, ids: [fixture.shots[0].id] });

      // saving the candidate and approving it (what the confirm does) stales exactly what the preview listed
      const beforeStale = staleIds(fixture);
      const saved = await fixture.postDocument(fixture.project.id, 'shot_list', shotCandidate);
      await fixture.approveDocument(saved.id);
      expectImpact(fixture, beforeStale, shotImpact);
    } finally {
      await fixture.close();
    }
  });

  it('plans a long unsaved shot list that would not fit in a URL (16 KB header limit)', async () => {
    const fixture = await createFixture();
    try {
      // every shot rewritten with long but schema-valid prompts, as a paid writer or an edit can produce
      const candidate = { shots: shotList.shots.map((shot) => ({ ...shot, imagePrompt: `${shot.action}: ${'rain on glass, neon reflections, '.repeat(55)}`.trim(), continuityNotes: 'wet hair, torn sleeve, ring on the left hand; '.repeat(40).trim() })) };
      expect(JSON.stringify(candidate).length).toBeGreaterThan(16_384);
      const response = await fixture.request(`/projects/${fixture.project.id}/impact`, impactRequest({ documentId: fixture.firstShotList.id, content: candidate }));
      expect(response.status).toBe(200);
      const impact = await response.json() as StalenessImpact;
      // a writer's rewrite carries no shot keys; no shot matches an old one by content, so every old shot leaves and every new one is added
      expect(impact.retired.shots).toEqual({ count: fixture.shots.length, ids: fixture.shots.map(({ id }) => id).sort() });
      expect(impact.added.shots).toEqual(shotList.shots.map(({ ordinal }) => ordinal));
    } finally {
      await fixture.close();
    }
  });

  it('adds nothing for the first shot list, so its approval asks nothing', async () => {
    const fixture = await createFixture();
    try {
      const project = await fixture.json<{ id: string; latestEpisode: { id: string } }>('/projects', { method: 'POST', body: JSON.stringify({ logline: 'A second episode with no shots yet.' }) });
      await fixture.approveDocument((await fixture.postDocument(project.id, 'bible', bible)).id);
      await fixture.approveDocument((await fixture.postDocument(project.id, 'script', sampleScript)).id);
      const first = await fixture.postDocument(project.id, 'shot_list', shotList);
      const impact = await fixture.json<StalenessImpact>(`/projects/${project.id}/impact`, impactRequest({ documentId: first.id }));
      expect(impact.added.shots, 'an episode with no shots gains none').toEqual([]);
      expect({ lines: impact.lines.shots, retired: impact.retired.shots.count }, 'and loses none').toEqual({ lines: [], retired: 0 });
    } finally {
      await fixture.close();
    }
  });

  it('refuses a document approval planned against an approved version that changed meanwhile', async () => {
    const fixture = await createFixture();
    try {
      const planned = await fixture.postDocument(fixture.project.id, 'script', { ...sampleScript, title: 'planned script' });
      const rival = await fixture.postDocument(fixture.project.id, 'script', { ...sampleScript, title: 'approved elsewhere' });
      await fixture.approveDocument(rival.id);
      const before = staleIds(fixture);
      const refused = await fixture.request(`/documents/${planned.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'approved', expectedApprovedId: fixture.script.id }) });
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: 'approval changed', currentApprovedId: rival.id });
      expect(fixture.db.prepare('SELECT status FROM documents WHERE id = ?').get(planned.id)).toEqual({ status: 'draft' });
      expect(staleIds(fixture)).toEqual(before);
      const fresh = await fixture.request(`/documents/${planned.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'approved', expectedApprovedId: rival.id }) });
      expect(fresh.status).toBe(200);
    } finally {
      await fixture.close();
    }
  });

  it('previews and stales fresh keyframes and clips on already-stale shots after reference approval', async () => {
    const fixture = await createFixture();
    try {
      const candidate = await fixture.storage.put(Buffer.from('candidate'), {
        projectId: fixture.project.id,
        characterId: fixture.characters[0].id,
        kind: 'character_ref',
        mime: 'image/png',
        provider: 'mock',
      });
      const staleShot = fixture.shots[0];
      fixture.db.prepare('UPDATE shots SET stale_at = ? WHERE id = ?').run(staleTimestamp, staleShot.id);
      const freshKeyframe = await fixture.storage.put(Buffer.from('keyframe on stale shot'), {
        projectId: fixture.project.id,
        shotId: staleShot.id,
        kind: 'keyframe',
        mime: 'image/png',
        provider: 'mock',
        metadata: { referenceAssetIds: [fixture.characterRefs.get('ava')!.id] },
      });
      const before = staleIds(fixture);
      const affectedShots = fixture.shots.filter(({ ordinal }) => ordinal !== 2);
      const response = await fixture.request(`/projects/${fixture.project.id}/impact`, impactRequest({ characterId: fixture.characters[0].id, assetId: candidate.id }));
      expect(response.status).toBe(200);
      const impact = await response.json() as StalenessImpact;
      await fixture.json(`/characters/${fixture.characters[0].id}/approved-asset`, {
        method: 'PATCH',
        body: JSON.stringify({ assetId: candidate.id }),
      });
      expect(staleIds(fixture).assets.keyframe).toContain(freshKeyframe.id);
      expectImpact(fixture, before, impact);
      expect(impact.stale.shots).toEqual({ count: 0, ids: [] });
      expect(impact.stale.assets.keyframe).toEqual({
        count: 7,
        ids: expect.arrayContaining([freshKeyframe.id, ...affectedShots.map(({ ordinal }) => fixture.keyframes.get(ordinal)!.id)]),
      });
      expect(impact.stale.assets.clip).toEqual({ count: 6, ids: expect.arrayContaining(affectedShots.map(({ ordinal }) => fixture.clips.get(ordinal)!.id)) });
      expect(impact.stale.assets.episode).toEqual({ count: 1, ids: [fixture.episode.id] });
      expect(impact.episodeHasPath).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it.each(['keyframe', 'clip'] as const)('previews exactly what a %s approval makes stale', async (kind) => {
    const fixture = await createFixture();
    try {
      const { project, shots, storage, keyframes, clips, episode, json } = fixture;
      const shot = shots[0];
      const previous = (kind === 'keyframe' ? keyframes : clips).get(shot.ordinal)!;
      const candidate = await storage.put(Buffer.from('replacement'), {
        kind, projectId: project.id, shotId: shot.id, provider: 'mock', mime: previous.mime, metadata: previous.metadata,
      });
      const cut = await storage.put(Buffer.from('newest cut'), {
        kind: 'episode', projectId: project.id, episodeId: project.latestEpisode.id, provider: 'local', mime: 'video/mp4',
      });
      const subtitle = await storage.put(Buffer.from('subtitle'), {
        kind: 'subtitle', projectId: project.id, episodeId: project.latestEpisode.id, provider: 'local', mime: 'application/x-subrip',
      });
      const preview = (assetId: string) => json<StalenessImpact>(`/projects/${project.id}/impact`, impactRequest({ shotId: shot.id, assetId }));
      const approve = (assetId: string) => json(`/shots/${shot.id}/approved-${kind}`, {
        method: 'PATCH', body: JSON.stringify({ assetId, expectedApprovedId: previous.id }),
      });

      const before = staleIds(fixture);
      const unchanged = await preview(previous.id);
      await approve(previous.id);
      expect(staleIds(fixture)).toEqual(before);
      expectImpact(fixture, before, unchanged);

      const impact = await preview(candidate.id);
      expect(staleIds(fixture), 'preview is read-only').toEqual(before);
      expect(impact.stale.assets.clip.ids).toEqual(kind === 'keyframe' ? [clips.get(shot.ordinal)!.id] : []);
      expect(impact.stale.assets.episode.ids).toEqual([cut.id]);
      expect(impact.stale.assets.subtitle.ids).toEqual([subtitle.id]);
      expect(impact.history.assets).toEqual([episode.id]);
      expect(impact.episodeHasPath).toBe(true);
      await approve(candidate.id);
      expectImpact(fixture, before, impact);
    } finally {
      await fixture.close();
    }
  });

  it.each(['keyframe', 'clip'] as const)('refuses a %s approval if an additional cut appeared after the preview', async (kind) => {
    const fixture = await createFixture();
    try {
      const { project, shots, storage, keyframes, clips, request, json } = fixture;
      const shot = shots[0];
      const previous = (kind === 'keyframe' ? keyframes : clips).get(shot.ordinal)!;
      const candidate = await storage.put(Buffer.from('replacement'), {
        kind, projectId: project.id, shotId: shot.id, provider: 'mock', mime: previous.mime, metadata: previous.metadata,
      });
      const preview = () => json<StalenessImpact>(`/projects/${project.id}/impact`, impactRequest({ shotId: shot.id, assetId: candidate.id }));
      const fingerprint = (impact: StalenessImpact) => JSON.stringify([
        Object.entries(impact.stale.assets).sort(([a], [b]) => a.localeCompare(b)).map(([assetKind, { ids }]) => [assetKind, [...ids].sort()]),
        [...impact.history.assets].sort(),
      ]);
      const approve = (impact: StalenessImpact) => request(`/shots/${shot.id}/approved-${kind}`, {
        method: 'PATCH', body: JSON.stringify({ assetId: candidate.id, expectedApprovedId: previous.id, expectedImpact: fingerprint(impact) }),
      });
      const original = await preview();
      const cut = await storage.put(Buffer.from('cut assembled after the preview'), {
        kind: 'episode', projectId: project.id, episodeId: project.latestEpisode.id, provider: 'local', mime: 'video/mp4',
      });
      const before = staleIds(fixture);
      const conflict = await approve(original);
      expect(conflict.status, 'a changed plan refuses approval').toBe(409);
      expect(await conflict.json()).toEqual({ error: 'impact changed' });
      expect(staleIds(fixture)).toEqual(before);
      const reloaded = (await json<Shot[]>(`/projects/${project.id}/shots?episode=1`)).find(({ id }) => id === shot.id)!;
      expect(kind === 'keyframe' ? reloaded.approvedKeyframeAssetId : reloaded.approvedClipAssetId).toBe(previous.id);

      const updated = await preview();
      expect(updated.stale.assets.episode.ids).toContain(cut.id);
      expect((await approve(updated)).status).toBe(200);
      expectImpact(fixture, before, updated);
    } finally {
      await fixture.close();
    }
  });

  describe('fast review batch approval', () => {
    /** A new keyframe for each of the first `n` shots, a newest cut and its subtitle file, and the batch's preview and approve routes. */
    const batchFixture = async (n = 2) => {
      const fixture = await createFixture();
      const { project, shots, storage, keyframes, json, request } = fixture;
      const picked = shots.slice(0, n);
      const candidates: Asset[] = [];
      for (const shot of picked) {
        const previous = keyframes.get(shot.ordinal)!;
        candidates.push(await storage.put(Buffer.from(`replacement ${shot.ordinal}`), {
          kind: 'keyframe', projectId: project.id, shotId: shot.id, provider: 'mock', mime: previous.mime, metadata: previous.metadata,
        }));
      }
      const cut = await storage.put(Buffer.from('newest cut'), { kind: 'episode', projectId: project.id, episodeId: project.latestEpisode.id, provider: 'local', mime: 'video/mp4' });
      const subtitle = await storage.put(Buffer.from('subtitle'), { kind: 'subtitle', projectId: project.id, episodeId: project.latestEpisode.id, provider: 'local', mime: 'application/x-subrip' });
      const choices: Array<{ shotId: string; assetId: string; expectedApprovedId: string | null }> = picked.map((shot, i) => ({ shotId: shot.id, assetId: candidates[i].id, expectedApprovedId: keyframes.get(shot.ordinal)!.id }));
      const preview = () => json<StalenessImpact>(`/projects/${project.id}/impact`, impactRequest({ shots: choices.map(({ shotId, assetId }) => ({ shotId, assetId })) }));
      const approve = (impact: StalenessImpact, shots = choices) => request(`/projects/${project.id}/approved-shot-assets`, {
        method: 'PATCH', body: JSON.stringify({ kind: 'keyframe', shots, expectedImpact: shotAssetImpactFingerprint(impact) }),
      });
      const approved = () => picked.map((shot) => (fixture.db.prepare('SELECT approved_keyframe_asset_id AS id FROM shots WHERE id = ?').get(shot.id) as { id: string }).id);
      return { fixture, picked, candidates, cut, subtitle, choices, preview, approve, approved };
    };

    it('previews the union of every approval, counts the shared cut once, and writes exactly that plan on confirm', async () => {
      const { fixture, picked, candidates, cut, subtitle, preview, approve, approved } = await batchFixture();
      try {
        const before = staleIds(fixture);
        const approvedBefore = approved();
        const impact = await preview();
        expect(staleIds(fixture), 'the preview writes nothing').toEqual(before);
        expect(approved(), 'the preview approves nothing').toEqual(approvedBefore);
        expect(impact.stale.assets.clip.ids, 'each shot stales its own clip').toEqual(picked.map((shot) => fixture.clips.get(shot.ordinal)!.id).sort());
        expect(impact.stale.assets.episode, 'the cut both approvals stale is counted once').toEqual({ count: 1, ids: [cut.id] });
        expect(impact.stale.assets.subtitle).toEqual({ count: 1, ids: [subtitle.id] });
        expect(impact.history.assets, 'the older cut is history once').toEqual([fixture.episode.id]);
        expect(impact.episodeHasPath).toBe(true);

        const response = await approve(impact);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ approved: 2 });
        expect(approved()).toEqual(candidates.map(({ id }) => id));
        expectImpact(fixture, before, impact);
      } finally {
        await fixture.close();
      }
    });

    it('writes nothing when the combined plan changed after the preview, and returns the new plan', async () => {
      const { fixture, approve, preview, approved } = await batchFixture();
      try {
        const original = await preview();
        const later = await fixture.storage.put(Buffer.from('cut assembled after the preview'), {
          kind: 'episode', projectId: fixture.project.id, episodeId: fixture.project.latestEpisode.id, provider: 'local', mime: 'video/mp4',
        });
        const before = staleIds(fixture);
        const approvedBefore = approved();
        const conflict = await approve(original);
        expect(conflict.status, 'a changed plan refuses the whole batch').toBe(409);
        const body = await conflict.json() as { error: string; impact: StalenessImpact };
        expect(body.error).toBe('impact changed');
        expect(body.impact, 'the refusal carries the new combined plan').toEqual(await preview());
        expect(body.impact.stale.assets.episode.ids).toContain(later.id);
        expect(staleIds(fixture), 'nothing went stale').toEqual(before);
        expect(approved(), 'no shot of the batch was approved').toEqual(approvedBefore);

        expect((await approve(body.impact)).status).toBe(200);
        expectImpact(fixture, before, body.impact);
      } finally {
        await fixture.close();
      }
    });

    it('is atomic: one refused item writes nothing for any item', async () => {
      const { fixture, picked, choices, preview, approve, approved } = await batchFixture(3);
      try {
        const impact = await preview();
        const before = staleIds(fixture);
        const approvedBefore = approved();
        const otherClip = fixture.clips.get(picked[2].ordinal)!.id;
        for (const [refusal, shots, status, error] of [
          // the last shot no longer approves the version the board read
          ['approval changed', choices.map((c, i) => (i === 2 ? { ...c, expectedApprovedId: null } : c)), 409, 'approval changed'],
          // the last item is a clip in a keyframe batch
          ['wrong kind', choices.map((c, i) => (i === 2 ? { ...c, assetId: otherClip } : c)), 400, 'asset does not belong to shot'],
          // the same shot twice
          ['duplicate shot', [...choices, choices[0]], 400, 'validation failed'],
        ] as const) {
          const response = await approve(impact, [...shots]);
          expect(response.status, refusal).toBe(status);
          expect(((await response.json()) as { error: string }).error, refusal).toBe(error);
          expect(staleIds(fixture), `${refusal}: nothing went stale`).toEqual(before);
          expect(approved(), `${refusal}: no shot was approved, not even the ones before it`).toEqual(approvedBefore);
        }
      } finally {
        await fixture.close();
      }
    });

    it('refuses a clip batch whose last clip was made from an older keyframe, in the preview and on approve, and writes nothing', async () => {
      const fixture = await createFixture();
      try {
        const { project, shots, storage, keyframes, clips, request } = fixture;
        const picked = shots.slice(0, 3);
        const olderKeyframe = await storage.put(Buffer.from('older keyframe'), {
          kind: 'keyframe', projectId: project.id, shotId: picked[2].id, provider: 'mock', mime: 'image/png', metadata: keyframes.get(picked[2].ordinal)!.metadata,
        });
        const choices = [];
        for (const [i, shot] of picked.entries()) {
          const source = i === 2 ? olderKeyframe.id : keyframes.get(shot.ordinal)!.id;
          const clip = await storage.put(Buffer.from(`replacement clip ${shot.ordinal}`), {
            kind: 'clip', projectId: project.id, shotId: shot.id, provider: 'mock', mime: 'video/mp4', metadata: { sourceAssetId: source },
          });
          choices.push({ shotId: shot.id, assetId: clip.id, expectedApprovedId: clips.get(shot.ordinal)!.id });
        }
        const approvedClips = () => picked.map((shot) => (fixture.db.prepare('SELECT approved_clip_asset_id AS id FROM shots WHERE id = ?').get(shot.id) as { id: string }).id);
        const before = staleIds(fixture);
        const approvedBefore = approvedClips();

        const preview = await request(`/projects/${project.id}/impact`, impactRequest({ shots: choices.map(({ shotId, assetId }) => ({ shotId, assetId })) }));
        expect(preview.status, 'the batch preview refuses a stale source').toBe(409);
        expect(await preview.json()).toEqual({ error: 'asset source is no longer current' });
        // the first two clips stale the same cut the third would, so their plan is the plan the whole batch would confirm
        const plan = await fixture.json<StalenessImpact>(`/projects/${project.id}/impact`, impactRequest({ shots: choices.slice(0, 2).map(({ shotId, assetId }) => ({ shotId, assetId })) }));
        const approval = await request(`/projects/${project.id}/approved-shot-assets`, {
          method: 'PATCH', body: JSON.stringify({ kind: 'clip', shots: choices, expectedImpact: shotAssetImpactFingerprint(plan) }),
        });
        expect(approval.status, 'the batch approval refuses a stale source').toBe(409);
        expect(await approval.json()).toEqual({ error: 'asset source is no longer current' });
        expect(staleIds(fixture), 'nothing went stale').toEqual(before);
        expect(approvedClips(), 'no clip of the batch was approved, not even the ones before it').toEqual(approvedBefore);
      } finally {
        await fixture.close();
      }
    });

    it('refuses a batch whose shots belong to more than one episode, in the preview and on approve', async () => {
      const { fixture, picked, choices, preview, approve, approved } = await batchFixture();
      try {
        const impact = await preview();
        const otherEpisode = randomUUID();
        const timestamp = new Date().toISOString();
        fixture.db.prepare('INSERT INTO episodes (id, project_id, number, created_at, updated_at) VALUES (?, ?, 2, ?, ?)').run(otherEpisode, fixture.project.id, timestamp, timestamp);
        fixture.db.prepare('UPDATE shots SET episode_id = ? WHERE id = ?').run(otherEpisode, picked[1].id);
        const before = staleIds(fixture);
        const approvedBefore = approved();

        const refusedPreview = await fixture.request(`/projects/${fixture.project.id}/impact`, impactRequest({ shots: choices.map(({ shotId, assetId }) => ({ shotId, assetId })) }));
        expect(refusedPreview.status, 'a cross-episode preview is refused').toBe(400);
        const refused = await approve(impact);
        expect(refused.status, 'a cross-episode batch is refused').toBe(400);
        expect(await refused.json()).toEqual({ error: 'asset does not belong to shot' });
        expect(staleIds(fixture), 'nothing went stale').toEqual(before);
        expect(approved(), 'no shot of the batch was approved').toEqual(approvedBefore);
      } finally {
        await fixture.close();
      }
    });
  });

  it('refuses to preview approval of a clip from an older keyframe', async () => {
    const fixture = await createFixture();
    try {
      const { project, shots, storage, keyframes, request } = fixture;
      const shot = shots[0];
      const previousSource = await storage.put(Buffer.from('old keyframe'), {
        kind: 'keyframe', projectId: project.id, shotId: shot.id, provider: 'mock', mime: 'image/png',
        metadata: keyframes.get(shot.ordinal)!.metadata,
      });
      const candidate = await storage.put(Buffer.from('old source'), {
        kind: 'clip', projectId: project.id, shotId: shot.id, provider: 'mock', mime: 'video/mp4',
        metadata: { sourceAssetId: previousSource.id },
      });
      const target = { shotId: shot.id, assetId: candidate.id };
      const preview = await request(`/projects/${project.id}/impact`, impactRequest(target));
      const approval = await request(`/shots/${shot.id}/approved-clip`, {
        method: 'PATCH', body: JSON.stringify({ assetId: candidate.id }),
      });
      expect(preview.status, 'a stale-source preview is refused').toBe(409);
      expect(approval.status).toBe(409);
      expect(await preview.json()).toEqual(await approval.json());
    } finally {
      await fixture.close();
    }
  });

  it('rejects incomplete and mixed impact queries without changing document listing', async () => {
    const fixture = await createFixture();
    try {
      const project = `/projects/${fixture.project.id}`;
      const documentId = fixture.firstBible.id;
      const characterId = fixture.characters[0].id;
      const assetId = fixture.characterRefs.get('ava')!.id;
      for (const query of [{}, { characterId }, { assetId }, { documentId, characterId }, { documentId, characterId, assetId }, { documentId, content: { title: 'not a bible' } }]) {
        expect((await fixture.request(`${project}/impact`, impactRequest(query))).status, JSON.stringify(query)).toBe(400);
      }
      const documents = await fixture.json<Document[]>(`${project}/documents?episode=1&kind=bible&impactDocumentId=${fixture.script.id}`);
      expect(documents.map(({ id }) => id)).toEqual([fixture.firstBible.id]);
    } finally {
      await fixture.close();
    }
  });

  it('rejects missing and cross-project impact targets', async () => {
    const fixture = await createFixture();
    try {
      const missing = await fixture.request(`/projects/${fixture.project.id}/impact`, impactRequest({ documentId: '00000000-0000-4000-8000-000000000000' }));
      expect(missing.status).toBe(404);
      const other = await fixture.json<{ id: string; latestEpisode: { id: string } }>('/projects', { method: 'POST', body: JSON.stringify({ logline: 'other' }) });
      const mismatch = await fixture.request(`/projects/${other.id}/impact`, impactRequest({ documentId: fixture.firstBible.id }));
      expect(mismatch.status).toBe(404);
      const characterMismatch = await fixture.request(`/projects/${other.id}/impact`, impactRequest({ characterId: fixture.characters[0].id, assetId: fixture.characterRefs.get('ava')!.id }));
      expect(characterMismatch.status).toBe(404);
      const shotId = fixture.shots[0].id;
      const assetId = fixture.keyframes.get(fixture.shots[0].ordinal)!.id;
      for (const [projectId, query] of [
        [other.id, { shotId, assetId }],
        [fixture.project.id, { shotId: fixture.shots[1].id, assetId }],
        [fixture.project.id, { shotId, assetId: fixture.episode.id }],
      ] as const) {
        expect((await fixture.request(`/projects/${projectId}/impact`, impactRequest(query))).status).toBe(404);
      }
    } finally {
      await fixture.close();
    }
  });

  it('previews and stales only keyframes and clips of shots using an updated prop plus the episode', async () => {
    const app = await setup();
    try {
      const json = async <T>(route: string, init?: RequestInit) => {
        const response = await app.request(route, init);
        expect(response.status, `${init?.method ?? 'GET'} ${route}`).toBeLessThan(300);
        return await response.json() as T;
      };
      const project = await json<{ id: string; latestEpisode: { id: string } }>('/projects', { method: 'POST', body: JSON.stringify({ logline: 'A watchmaker guards a watch.' }) });
      const propBible = await json<Document>(`/projects/${project.id}/documents`, {
        method: 'POST',
        body: JSON.stringify({
          kind: 'bible',
          content: {
            ...sampleBible,
            characters: [{ ...sampleBible.characters[0], slug: 'maren', name: 'Maren' }],
            props: [{ slug: 'watch', name: 'Watch', description: '38 mm brushed steel case, cream dial, brown leather strap' }],
          },
        }),
      });
      await json(`/documents/${propBible.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'approved' }) });
      const scriptDoc = await json<Document>(`/projects/${project.id}/documents`, { method: 'POST', body: JSON.stringify({ kind: 'script', episodeId: project.latestEpisode.id, content: sampleScript }) });
      await json(`/documents/${scriptDoc.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'approved' }) });
      const propShotList = await json<Document>(`/projects/${project.id}/documents`, {
        method: 'POST',
        body: JSON.stringify({
          kind: 'shot_list', episodeId: project.latestEpisode.id,
          content: {
            shots: sampleShotList.shots.map((shot, index) => ({
              ...shot,
              ordinal: index + 1,
              castSlugs: ['maren'],
              propSlugs: index < 3 ? ['watch'] : [],
              action: `shot ${index + 1}`,
            })),
          },
        }),
      });
      await json(`/documents/${propShotList.id}/status`, { method: 'PATCH', body: JSON.stringify({ status: 'approved' }) });

      const subjects = await json<Character[]>(`/projects/${project.id}/characters`);
      const maren = subjects.find((subject) => subject.slug === 'maren')!;
      const watch = subjects.find((subject) => subject.slug === 'watch')!;
      expect(watch.kind).toBe('prop');
      const shots = await json<Shot[]>(`/projects/${project.id}/shots?episode=1`);
      const storage = createAssetStorage(app.db, app.assetsRoot);

      const marenRef = await storage.put(Buffer.from('maren'), { projectId: project.id, characterId: maren.id, kind: 'character_ref', mime: 'image/png', provider: 'mock' });
      const watchRef = await storage.put(Buffer.from('watch-v1'), { projectId: project.id, characterId: watch.id, kind: 'character_ref', mime: 'image/png', provider: 'mock' });
      await json(`/characters/${maren.id}/approved-asset`, { method: 'PATCH', body: JSON.stringify({ assetId: marenRef.id }) });
      await json(`/characters/${watch.id}/approved-asset`, { method: 'PATCH', body: JSON.stringify({ assetId: watchRef.id }) });

      const keyframes = new Map<number, Asset>();
      const clips = new Map<number, Asset>();
      for (const shot of shots) {
        const referenceAssetIds = shot.ordinal <= 3 ? [marenRef.id, watchRef.id] : [marenRef.id];
        const keyframe = await storage.put(Buffer.from(`kf-${shot.ordinal}`), {
          projectId: project.id, shotId: shot.id, kind: 'keyframe', mime: 'image/png', provider: 'mock', metadata: { referenceAssetIds },
        });
        keyframes.set(shot.ordinal, keyframe);
        await json(`/shots/${shot.id}/approved-keyframe`, { method: 'PATCH', body: JSON.stringify({ assetId: keyframe.id }) });
        const clip = await storage.put(Buffer.from(`clip-${shot.ordinal}`), {
          projectId: project.id, shotId: shot.id, kind: 'clip', mime: 'video/mp4', provider: 'mock', metadata: { sourceAssetId: keyframe.id },
        });
        clips.set(shot.ordinal, clip);
        await json(`/shots/${shot.id}/approved-clip`, { method: 'PATCH', body: JSON.stringify({ assetId: clip.id }) });
      }
      const episode = await storage.put(Buffer.from('episode'), { projectId: project.id, episodeId: project.latestEpisode.id, kind: 'episode', mime: 'video/mp4', provider: 'mock' });
      app.db.prepare('UPDATE assets SET stale_at = NULL WHERE project_id = ?').run(project.id);

      const newWatchRef = await storage.put(Buffer.from('watch-v2'), { projectId: project.id, characterId: watch.id, kind: 'character_ref', mime: 'image/png', provider: 'mock' });
      const pseudoFixture = { db: app.db, project } as Fixture;
      const before = staleIds(pseudoFixture);
      const impact = await json<StalenessImpact>(`/projects/${project.id}/impact`, impactRequest({ characterId: watch.id, assetId: newWatchRef.id }));
      await json(`/characters/${watch.id}/approved-asset`, { method: 'PATCH', body: JSON.stringify({ assetId: newWatchRef.id }) });

      expectImpact(pseudoFixture, before, impact);
      expect(impact.stale.shots).toEqual({ count: 0, ids: [] });
      expect([...impact.stale.assets.keyframe.ids].sort()).toEqual([1, 2, 3].map((n) => keyframes.get(n)!.id).sort());
      expect([...impact.stale.assets.clip.ids].sort()).toEqual([1, 2, 3].map((n) => clips.get(n)!.id).sort());
      expect(impact.stale.assets.episode).toEqual({ count: 1, ids: [episode.id] });

      const assets = await json<Asset[]>(`/projects/${project.id}/assets?episode=1`);
      const byId = new Map(assets.map((asset) => [asset.id, asset]));
      for (const ordinal of [4, 5, 6]) {
        expect(byId.get(keyframes.get(ordinal)!.id)?.staleAt).toBeNull();
        expect(byId.get(clips.get(ordinal)!.id)?.staleAt).toBeNull();
      }
    } finally {
      await app.close();
    }
  });

  it('re-approving a legacy shot list stored without propSlugs unchanged stales nothing', async () => {
    const fixture = await createFixture();
    try {
      for (const row of fixture.db.prepare('SELECT id, content_json FROM shots WHERE project_id = ?').all(fixture.project.id) as Array<{ id: string; content_json: string }>) {
        const legacy = JSON.parse(row.content_json) as Record<string, unknown>;
        delete legacy.propSlugs;
        fixture.db.prepare('UPDATE shots SET content_json = ? WHERE id = ?').run(JSON.stringify(legacy), row.id);
      }
      const legacyInput = {
        shots: shotList.shots.map((shot) => {
          const copy: Record<string, unknown> = structuredClone(shot);
          delete copy.propSlugs;
          return copy;
        }),
      };
      const candidate = await fixture.postDocument(fixture.project.id, 'shot_list', legacyInput);
      const before = staleIds(fixture);
      const impact = await fixture.json<StalenessImpact>(`/projects/${fixture.project.id}/impact`, impactRequest({ documentId: candidate.id }));
      await fixture.approveDocument(candidate.id);
      expectImpact(fixture, before, impact);
      expect(impact.stale.shots).toEqual({ count: 0, ids: [] });
      expect(impact.stale.assets.keyframe).toEqual({ count: 0, ids: [] });
      expect(impact.stale.assets.clip).toEqual({ count: 0, ids: [] });
      expect(impact.stale.assets.episode).toEqual({ count: 0, ids: [] });
    } finally {
      await fixture.close();
    }
  });
});

describe('end keyframe staleness and approval', () => {
  const endState = 'Ava stands at the roof edge.';
  const endList = { shots: shotList.shots.map((shot, index) => (index === 0 ? { ...shot, endState } : shot)) };

  /** shot 1's approved end keyframe, drawn from its approved start keyframe and Ava's approved reference */
  async function withEndKeyframe() {
    const fixture = await createFixture(bible, endList);
    const shot = fixture.shots[0];
    const end = await putEnd(fixture, {});
    const preview = await fixture.json<StalenessImpact>(`/projects/${fixture.project.id}/impact`, impactRequest({ shotId: shot.id, assetId: end.id }));
    // the plain clip does not end on the new end frame, so it and the cut go stale
    const clip = fixture.clips.get(1)!;
    expect(Object.fromEntries(Object.entries(preview.stale.assets).filter(([, { count }]) => count > 0)))
      .toEqual({ clip: { count: 1, ids: [clip.id] }, episode: { count: 1, ids: [fixture.episode.id] } });
    const before = staleIds(fixture);
    const approved = await fixture.json<Shot>(`/shots/${shot.id}/approved-end-keyframe`, {
      method: 'PATCH', body: JSON.stringify({ assetId: end.id, expectedApprovedId: null, expectedImpact: shotAssetImpactFingerprint(preview) }),
    });
    expect(approved).toMatchObject({ approvedKeyframeAssetId: fixture.keyframes.get(1)!.id, approvedEndKeyframeAssetId: end.id });
    expectImpact(fixture, before, preview);
    expect(isAssetSourceCurrent(fixture.db, clip.id)).toBe(false);
    return { fixture, shot, end };
  }
  /** a clip of shot 1 animated from its approved start keyframe, ending on `endSourceAssetId` when given */
  const putClip = (fixture: Fixture, endSourceAssetId?: string) => fixture.storage.put(Buffer.from(`clip ${randomUUID()}`), {
    projectId: fixture.project.id, shotId: fixture.shots[0].id, kind: 'clip', mime: 'video/mp4', provider: 'mock',
    metadata: { sourceAssetId: fixture.keyframes.get(1)!.id, ...(endSourceAssetId ? { endSourceAssetId } : {}) },
  });
  /** shot 1 with an approved end keyframe and an approved clip that ends on it */
  async function withEndFrameClip() {
    const setup = await withEndKeyframe();
    const clip = await putClip(setup.fixture, setup.end.id);
    expect((await setup.fixture.request(`/shots/${setup.shot.id}/approved-clip`, { method: 'PATCH', body: JSON.stringify({ assetId: clip.id }) })).status).toBe(200);
    return { ...setup, clip };
  }
  const putEnd = (fixture: Fixture, metadata: Record<string, unknown>, shotId = fixture.shots[0].id) => fixture.storage.put(Buffer.from(`end ${randomUUID()}`), {
    projectId: fixture.project.id, shotId, kind: 'end_keyframe', mime: 'image/png', provider: 'mock',
    metadata: {
      sourceAssetId: fixture.keyframes.get(1)!.id, referenceAssetIds: [fixture.characterRefs.get('ava')!.id], endState,
      shotFingerprint: shotFingerprint(fixture.shots[0].content), ...metadata,
    },
  });
  const isStale = (fixture: Fixture, id: string) => (fixture.db.prepare('SELECT stale_at FROM assets WHERE id = ?').get(id) as { stale_at: string | null }).stale_at !== null;

  /** previews the change, applies it, and checks the write matches the preview and stales the end keyframe */
  async function expectStales(fixture: Fixture, end: Asset, preview: () => Promise<StalenessImpact>, apply: () => Promise<unknown>) {
    const before = staleIds(fixture);
    const impact = await preview();
    expect(impact.stale.assets.end_keyframe.ids).toContain(end.id);
    expect(isStale(fixture, end.id)).toBe(false);
    await apply();
    expectImpact(fixture, before, impact);
    expect(isStale(fixture, end.id)).toBe(true);
    expect(isAssetSourceCurrent(fixture.db, end.id)).toBe(false);
  }

  const dismiss = (fixture: Fixture, shotId: string, assetId: string) => fixture.request(`/shots/${shotId}/dismissed-end-keyframe`, { method: 'PATCH', body: JSON.stringify({ assetId }) });
  const endPointers = (fixture: Fixture, shotId: string) => fixture.db.prepare('SELECT approved_end_keyframe_asset_id AS approved, dismissed_end_keyframe_asset_id AS dismissed FROM shots WHERE id = ?').get(shotId);

  it('dismisses an unused end frame without deleting it or staling anything, and the plain clip stays current', async () => {
    const fixture = await createFixture(bible, endList);
    try {
      const shot = fixture.shots[0];
      const clip = fixture.clips.get(1)!;
      const end = await putEnd(fixture, {});
      const before = staleIds(fixture);
      const response = await dismiss(fixture, shot.id, end.id);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ id: shot.id, approvedEndKeyframeAssetId: null, dismissedEndKeyframeAssetId: end.id });
      expect(staleIds(fixture)).toEqual(before);
      expect(isAssetSourceCurrent(fixture.db, clip.id)).toBe(true);
      expect(fixture.storage.get(end.id)).toMatchObject({ id: end.id, staleAt: null });
      // the choice is stored: the next read of the shots carries it
      const listed = await fixture.json<Array<Shot>>(`/projects/${fixture.project.id}/shots?episode=1`);
      expect(listed.find((entry) => entry.id === shot.id)).toMatchObject({ dismissedEndKeyframeAssetId: end.id });
    } finally {
      await fixture.close();
    }
  });

  it('dismissing lets a stale approved end frame go, so the clip runs plain, and stales nothing more', async () => {
    const { fixture, shot, end } = await withEndKeyframe();
    try {
      fixture.db.prepare('UPDATE assets SET stale_at = ? WHERE id = ?').run(staleTimestamp, end.id);
      const plain = await putClip(fixture);
      expect(isAssetSourceCurrent(fixture.db, plain.id)).toBe(true);
      const before = staleIds(fixture);
      expect((await dismiss(fixture, shot.id, end.id)).status).toBe(200);
      expect(endPointers(fixture, shot.id)).toEqual({ approved: null, dismissed: end.id });
      expect(staleIds(fixture)).toEqual(before);
      expect(isAssetSourceCurrent(fixture.db, plain.id)).toBe(true);
    } finally {
      await fixture.close();
    }
  });

  it('keeps the approved end frame in use when a newer one is dismissed, and refuses to dismiss the one in use', async () => {
    const { fixture, shot, end } = await withEndKeyframe();
    try {
      const next = await putEnd(fixture, {});
      const before = staleIds(fixture);
      expect((await dismiss(fixture, shot.id, next.id)).status).toBe(200);
      expect(endPointers(fixture, shot.id)).toEqual({ approved: end.id, dismissed: next.id });
      // dropping the end frame the clip ends on would stale it: that is an approval with an impact preview, not a dismissal
      expect((await dismiss(fixture, shot.id, end.id)).status).toBe(409);
      expect(endPointers(fixture, shot.id)).toEqual({ approved: end.id, dismissed: next.id });
      expect(staleIds(fixture)).toEqual(before);
      // another shot's end frame, or a start keyframe, is not this shot's end frame
      expect((await dismiss(fixture, shot.id, (await putEnd(fixture, {}, fixture.shots[1].id)).id)).status).toBe(400);
      expect((await dismiss(fixture, shot.id, fixture.keyframes.get(1)!.id)).status).toBe(400);
    } finally {
      await fixture.close();
    }
  });

  it('approves through the impact-confirmed route and refuses a foreign, stale, or mismatched end keyframe', async () => {
    const { fixture, shot, end } = await withEndKeyframe();
    try {
      expect(isAssetSourceCurrent(fixture.db, end.id)).toBe(true);
      const approve = (shotId: string, assetId: string, body: object = {}) => fixture.request(`/shots/${shotId}/approved-end-keyframe`, { method: 'PATCH', body: JSON.stringify({ assetId, ...body }) });
      // another shot's end keyframe, and a start keyframe, are not this shot's end frame
      const foreign = await putEnd(fixture, {}, fixture.shots[1].id);
      expect((await approve(shot.id, foreign.id)).status).toBe(400);
      expect((await approve(shot.id, fixture.keyframes.get(1)!.id)).status).toBe(400);
      // drawn from another start frame, toward another end state, or from other references
      for (const metadata of [{ sourceAssetId: fixture.keyframes.get(2)!.id }, { endState: 'Ava sits down.' }, { referenceAssetIds: [fixture.characterRefs.get('ben')!.id] }]) {
        const other = await putEnd(fixture, metadata);
        expect(isAssetSourceCurrent(fixture.db, other.id)).toBe(false);
        expect((await approve(shot.id, other.id)).status).toBe(409);
      }
      const next = await putEnd(fixture, {});
      expect((await approve(shot.id, next.id, { expectedApprovedId: null })).status).toBe(409);
      expect((await approve(shot.id, next.id, { expectedApprovedId: end.id, expectedImpact: 'outdated' })).status).toBe(409);
      expect((await approve(shot.id, next.id, { expectedApprovedId: end.id })).status).toBe(200);
      // the older end keyframe is history, never counted
      expect(isStale(fixture, end.id)).toBe(false);
      expect(fixture.db.prepare('SELECT approved_end_keyframe_asset_id AS id FROM shots WHERE id = ?').get(shot.id)).toEqual({ id: next.id });
      // the batch review approval names the kind
      const batch = await fixture.request(`/projects/${fixture.project.id}/approved-shot-assets`, {
        method: 'PATCH', body: JSON.stringify({ kind: 'end_keyframe', shots: [{ shotId: shot.id, assetId: end.id, expectedApprovedId: next.id }], expectedImpact: shotAssetImpactFingerprint(await fixture.json<StalenessImpact>(`/projects/${fixture.project.id}/impact`, impactRequest({ shotId: shot.id, assetId: end.id }))) }),
      });
      expect(batch.status).toBe(200);
    } finally { await fixture.close(); }
  });

  it('goes stale when a new start keyframe is approved', async () => {
    const { fixture, shot, end } = await withEndKeyframe();
    try {
      const keyframe = await fixture.storage.put(Buffer.from('keyframe 1 v2'), {
        projectId: fixture.project.id, shotId: shot.id, kind: 'keyframe', mime: 'image/png', provider: 'mock',
        metadata: { referenceAssetIds: [fixture.characterRefs.get('ava')!.id] },
      });
      await expectStales(fixture, end,
        () => fixture.json<StalenessImpact>(`/projects/${fixture.project.id}/impact`, impactRequest({ shotId: shot.id, assetId: keyframe.id })),
        () => fixture.json(`/shots/${shot.id}/approved-keyframe`, { method: 'PATCH', body: JSON.stringify({ assetId: keyframe.id }) }));
    } finally { await fixture.close(); }
  });

  it('goes stale when a reference it used is replaced', async () => {
    const { fixture, end } = await withEndKeyframe();
    try {
      const ava = fixture.characters.find(({ slug }) => slug === 'ava')!;
      const reference = await fixture.storage.put(Buffer.from('ava v2'), { projectId: fixture.project.id, characterId: ava.id, kind: 'character_ref', mime: 'image/png', provider: 'mock' });
      await expectStales(fixture, end,
        () => fixture.json<StalenessImpact>(`/projects/${fixture.project.id}/impact`, impactRequest({ characterId: ava.id, assetId: reference.id })),
        () => fixture.json(`/characters/${ava.id}/approved-asset`, { method: 'PATCH', body: JSON.stringify({ assetId: reference.id }) }));
    } finally { await fixture.close(); }
  });

  it('goes stale on a style change, a script change, and a shot edit', async () => {
    const changes: Array<(fixture: Fixture) => Promise<Document>> = [
      (fixture) => fixture.postDocument(fixture.project.id, 'bible', { ...bible, visualRules: { ...bible.visualRules, palette: ['teal', 'gold'] } }),
      (fixture) => fixture.postDocument(fixture.project.id, 'script', { ...sampleScript, title: 'Changed script' }),
      (fixture) => fixture.postDocument(fixture.project.id, 'shot_list', { shots: keyed(fixture, endList.shots.map((shot, index) => (index === 0 ? { ...shot, action: 'Ava climbs the fire escape.' } : shot))) }),
    ];
    for (const change of changes) {
      const { fixture, end } = await withEndKeyframe();
      try {
        const document = await change(fixture);
        await expectStales(fixture, end,
          () => fixture.json<StalenessImpact>(`/projects/${fixture.project.id}/impact`, impactRequest({ documentId: document.id })),
          () => fixture.approveDocument(document.id));
      } finally { await fixture.close(); }
    }
  });

  it('an end state edit stales the end keyframe and the clip that ends on it, and the cut', async () => {
    const { fixture, shot, end, clip } = await withEndFrameClip();
    try {
      const cut = await fixture.storage.put(Buffer.from('episode v2'), { projectId: fixture.project.id, episodeId: fixture.project.latestEpisode.id, kind: 'episode', mime: 'video/mp4', provider: 'mock' });
      const document = await fixture.postDocument(fixture.project.id, 'shot_list', { shots: keyed(fixture, endList.shots.map((item, index) => (index === 0 ? { ...item, endState: 'Ava kneels at the roof edge.' } : item))) });
      const impact = await fixture.json<StalenessImpact>(`/projects/${fixture.project.id}/impact`, impactRequest({ documentId: document.id }));
      expect(Object.fromEntries(Object.entries(impact.stale.assets).filter(([, { count }]) => count > 0))).toEqual({
        end_keyframe: { count: 1, ids: [end.id] }, clip: { count: 1, ids: [clip.id] }, episode: { count: 1, ids: [cut.id] },
      });
      expect(impact.stale.shots.ids).toEqual([]);
      const before = staleIds(fixture);
      await fixture.approveDocument(document.id);
      expectImpact(fixture, before, impact);
      expect(isAssetSourceCurrent(fixture.db, fixture.keyframes.get(1)!.id)).toBe(true);
      expect(fixture.db.prepare('SELECT stale_at FROM shots WHERE id = ?').get(shot.id)).toEqual({ stale_at: null });
    } finally { await fixture.close(); }
  });

  it('an end state edit keeps a plain clip and the cut current', async () => {
    const fixture = await createFixture(bible, endList);
    try {
      const clip = fixture.clips.get(1)!;
      const document = await fixture.postDocument(fixture.project.id, 'shot_list', { shots: keyed(fixture, endList.shots.map((item, index) => (index === 0 ? { ...item, endState: 'Ava kneels at the roof edge.' } : item))) });
      const impact = await fixture.json<StalenessImpact>(`/projects/${fixture.project.id}/impact`, impactRequest({ documentId: document.id }));
      expect(Object.values(impact.stale.assets).every(({ count }) => count === 0)).toBe(true);
      await fixture.approveDocument(document.id);
      expect(isStale(fixture, clip.id)).toBe(false);
      expect(isStale(fixture, fixture.episode.id)).toBe(false);
      expect(isAssetSourceCurrent(fixture.db, clip.id)).toBe(true);
    } finally { await fixture.close(); }
  });

  it('keeps a clip current only while it ends on the approved current end frame', async () => {
    const { fixture, shot, end, clip } = await withEndFrameClip();
    try {
      expect(isAssetSourceCurrent(fixture.db, clip.id)).toBe(true);
      // with an approved end frame, a plain clip or one that ends on another frame is not current
      const plain = await putClip(fixture);
      const other = await putEnd(fixture, {});
      const onOther = await putClip(fixture, other.id);
      expect(isAssetSourceCurrent(fixture.db, plain.id)).toBe(false);
      expect(isAssetSourceCurrent(fixture.db, onOther.id)).toBe(false);
      expect((await fixture.request(`/shots/${shot.id}/approved-clip`, { method: 'PATCH', body: JSON.stringify({ assetId: plain.id }) })).status).toBe(409);
      // approving another end frame stales the clip that ends on the old one, and the cut
      const cut = await fixture.storage.put(Buffer.from('episode v2'), { projectId: fixture.project.id, episodeId: fixture.project.latestEpisode.id, kind: 'episode', mime: 'video/mp4', provider: 'mock' });
      const preview = await fixture.json<StalenessImpact>(`/projects/${fixture.project.id}/impact`, impactRequest({ shotId: shot.id, assetId: other.id }));
      expect(preview.stale.assets.clip.ids).toContain(clip.id);
      expect(preview.stale.assets.episode.ids).toEqual([cut.id]);
      expect((await fixture.request(`/shots/${shot.id}/approved-end-keyframe`, { method: 'PATCH', body: JSON.stringify({ assetId: other.id }) })).status).toBe(200);
      expect(isStale(fixture, clip.id)).toBe(true);
      expect(isAssetSourceCurrent(fixture.db, end.id)).toBe(true);
    } finally { await fixture.close(); }
  });

  it('a clip that ends on an end frame is not current when the shot approves none', async () => {
    const fixture = await createFixture(bible, endList);
    try {
      const end = await putEnd(fixture, {});
      expect(isAssetSourceCurrent(fixture.db, (await putClip(fixture, end.id)).id)).toBe(false);
      expect(isAssetSourceCurrent(fixture.db, fixture.clips.get(1)!.id)).toBe(true);
    } finally { await fixture.close(); }
  });
});
