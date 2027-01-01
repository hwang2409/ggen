// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi } from '../support/fakeApi';
import { jobKind } from '../support/fakeServer';
import { ninetyDaysId, uid } from '../support/ninetyDays';

// Fresh app module and fake server per test, so nothing carries over between tests.
const renderAt = async (path: string, api = installFakeApi()) => {
  window.history.replaceState(null, '', path.replace('/projects/ninety-days/', `/projects/${ninetyDaysId}/`));
  vi.resetModules();
  const { default: App } = await import('../../src/client/App');
  render(<StrictMode><App /></StrictMode>);
  return api;
};
const slow = { timeout: 4000 };
const card = (name: string) => screen.getByRole('article', { name });
const confirmImpact = async () => {
  const sheet = (await screen.findByText(/’s reference change will make/)).closest('dialog')!;
  fireEvent.click(within(sheet).getByText('Confirm approval'));
};


afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('cast & look', () => {
  it('shows a loading state, then the look strip and one card per character', async () => {
    await renderAt('/projects/ninety-days/cast');
    expect(await screen.findByText('Loading the cast…')).toHaveAttribute('role', 'status');
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    expect(screen.queryByRole('heading', { name: 'Props' })).not.toBeInTheDocument();
    const look = screen.getByRole('region', { name: 'Look' });
    expect(look).toHaveTextContent('9:16 · 720×1280');
    expect(look).toHaveTextContent('cold window key for the Vances');
    expect(screen.getByText('1 of 3 approved')).toBeInTheDocument();
    expect(within(card('Mara Quell')).getByText('approved v3')).toBeInTheDocument();
    expect(within(card('Julian Vance')).getByRole('button', { name: 'Approve v2' })).toHaveClass('primary');
    expect(within(card('Celeste Vance')).getByText('no reference yet')).toBeInTheDocument();
    // a fal project keeps the one-by-one paid review: no batch approval
    expect(screen.queryByRole('button', { name: /mock/ })).not.toBeInTheDocument();
  });

  it.each([
    { name: 'old rule even with neutral wording', rule: 1, prompt: 'Show the prop in its neutral initial state, before any story-driven change (for example, a lantern is unlit).', hint: true },
    { name: 'rule 2, which allowed the active fallback', rule: 2, prompt: 'Canonical reference with emerald luminescence.', hint: true },
    { name: 'current rule with revised wording', rule: 3, prompt: 'Depict the lantern before it is lit.', hint: false },
    { name: 'missing marker despite neutral wording', prompt: 'Show the prop in its neutral initial state, before any story-driven change (for example, a lantern is unlit).', hint: true },
    { name: 'missing marker and missing prompt', hint: true },
    { name: 'mock reference without a marker', provider: 'mock' as const, hint: false },
    { name: 'no approved shot override', hasOverride: false, prompt: 'One object only.', hint: false },
    { name: 'character card', kind: 'character' as const, prompt: 'One person only.', hint: false },
  ])('shows a prop reference regeneration hint only when needed ($name)', async ({ rule, prompt = null, provider = 'fal', kind = 'prop' as const, hasOverride = true, hint }) => {
    const api = installFakeApi({ production: 'board' });
    const prop = { slug: 'lantern', name: 'Lantern', description: 'Amber paper with a diagonal tear.' };
    const bible = api.documents.find((d) => d.kind === 'bible' && d.status === 'approved');
    const list = api.documents.find((d) => d.kind === 'shot_list' && d.status === 'approved');
    if (bible?.kind !== 'bible' || list?.kind !== 'shot_list') throw new Error('Expected approved story documents');
    bible.content.props = [prop];
    list.content.shots[0].propSlugs = [prop.slug];
    if (hasOverride) list.content.shots[0].propStates = [{ slug: prop.slug, state: 'lit' }];
    const row = { ...api.characters[0], ...prop, description: prop, kind, id: uid(593), approvedAssetId: uid(594) };
    api.characters.push(row);
    api.assets.push({ ...api.assets[0], id: row.approvedAssetId, characterId: row.id, version: 1, provider, prompt, metadata: rule === undefined ? {} : { propReferenceRule: rule, ...(rule === 3 ? { neutralAppearance: 'Red case with clear glass.' } : {}) } });

    await renderAt('/projects/ninety-days/cast', api);
    const lantern = within(await screen.findByRole('article', { name: prop.name }, slow));
    const advice = lantern.queryByText('Generate a new reference for consistent prop states across shots.');
    if (hint) expect(advice).toBeInTheDocument();
    else expect(advice).not.toBeInTheDocument();
    if (rule === 3) {
      expect(lantern.getByText('Neutral look used for the reference: Red case with clear glass.')).toBeInTheDocument();
      fireEvent.click(lantern.getByRole('link', { name: 'Edit neutral appearance in the guide' }));
      expect(await screen.findByLabelText('Prop 1 neutral appearance')).toBeInTheDocument();
    }
  });

  it('replaces an approved reference only on request and keeps every version', async () => {
    const api = installFakeApi({ production: 'board' });
    await renderAt('/projects/ninety-days/cast', api);
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    const mara = card('Mara Quell');
    fireEvent.click(within(mara).getByRole('button', { name: 'v1' }));
    fireEvent.click(within(mara).getByRole('button', { name: 'Use v1 instead of v3' }));
    await confirmImpact();
    await waitFor(() => expect(within(card('Mara Quell')).getByText('approved v1')).toBeInTheDocument(), slow);
    expect(within(card('Mara Quell')).getAllByRole('button', { name: /^v\d/ }).map((b) => b.textContent)).toEqual(['v1', 'v2', 'v3']);
  });

  it('shows a load error with one recovery action', async () => {
    const api = installFakeApi();
    api.failNext(/\/characters$/);
    await renderAt('/projects/ninety-days/cast', api);
    const alert = await screen.findByRole('alert', {}, slow);
    expect(alert).toHaveTextContent('The cast did not load.');
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('heading', { name: 'Cast references' }, slow)).toBeInTheDocument();
  });

  it('prices generation from the server, shows the job status, and says what a failed job may have cost', async () => {
    const api = installFakeApi();
    api.failNextJob('The provider timed out after 60 s');
    await renderAt('/projects/ninety-days/cast', api);
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    fireEvent.click(within(card('Celeste Vance')).getByRole('button', { name: /^Generate v1\s*up to \$0\.01$/ }));
    const running = within(card('Celeste Vance')).getByRole('status');
    expect(running).toHaveTextContent(/generating v1\s*queued · 0:00 elapsed · up to \$0\.01$/);
    await waitFor(() => expect(running).toHaveTextContent(/generating v1\s*generating · 0:0\d elapsed · up to \$0\.01$/), slow);
    expect(running).not.toHaveTextContent(/reserved|%/);
    const alert = await within(card('Celeste Vance')).findByRole('alert', {}, slow);
    expect(alert).toHaveTextContent('Reference v1 was not generated. The provider timed out after 60 s. It may have been charged up to $0.01; the ledger settles it.');
    fireEvent.click(within(card('Celeste Vance')).getByRole('button', { name: /^Generate v1\s*up to \$0\.01$/ }));
    await waitFor(() => expect(within(card('Celeste Vance')).getByText('v1 ready for review')).toBeInTheDocument(), slow);
    expect(within(card('Celeste Vance')).queryByRole('alert')).not.toBeInTheDocument();
    const celeste = api.characters.find((c) => c.name === 'Celeste Vance')!;
    expect(api.jobs.map((j) => [j.type, jobKind(j), j.items.map((i) => i.itemKey)])).toEqual([1, 2].map(() => ['pipeline', 'character_ref', [celeste.id]]));
  });

  it('turns paid references off with the server\'s reason when the cap would be passed, and keeps approving open', async () => {
    const api = installFakeApi();
    api.capReached = true;
    await renderAt('/projects/ninety-days/cast', api);
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    expect(within(card('Celeste Vance')).getByRole('button', { name: /^Generate v1/ })).toBeDisabled();
    expect(within(card('Celeste Vance')).getByText('The server will not queue a new version: up to $0.01 would pass the spend cap.')).toBeInTheDocument();
    expect(within(card('Julian Vance')).getByRole('button', { name: 'Approve v2' })).toBeEnabled();
  });

  it('picks a running reference job up again after a reload and follows it without queuing another', async () => {
    const api = installFakeApi();
    const celeste = api.characters.find((c) => c.name === 'Celeste Vance')!;
    api.queueJob('character_ref', [celeste.id]);
    await renderAt('/projects/ninety-days/cast', api);
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    await waitFor(() => expect(within(card('Celeste Vance')).getByRole('status')).toHaveTextContent(/generating v1\s*(queued|generating) · 0:0\d elapsed · up to \$0\.01$/), slow);
    // the followed job holds every other Generate, with the reason, until it is done
    expect(within(card('Mara Quell')).getByRole('button', { name: /^Generate v4/ })).toBeDisabled();
    expect(card('Mara Quell')).toHaveTextContent('One reference generates at a time. Generate opens again when Celeste Vance’s reference is done.');
    await waitFor(() => expect(within(card('Celeste Vance')).getByText('v1 ready for review')).toBeInTheDocument(), slow);
    expect(api.writes()).toEqual([]);
    expect(within(card('Mara Quell')).getByRole('button', { name: /^Generate v4/ })).toBeEnabled();
  });

  it('follows a running server pipeline job for every character it plans, started or not, after a reload', async () => {
    const api = installFakeApi();
    const [julian, celeste] = ['Julian Vance', 'Celeste Vance'].map((name) => api.characters.find((c) => c.name === name)!);
    // the server's shape: one attempt per started item, keyed `character:<id>:reference`; the rest wait in input.itemIds
    const job = api.holdJob(api.queueJob('character_ref', [`character:${julian.id}:reference`]));
    Object.assign(job, { type: 'pipeline', status: 'running', input: { action: 'character-references', intent: 'default', itemIds: [julian.id, celeste.id], requests: [], estimates: [] } });
    await renderAt('/projects/ninety-days/cast', api);
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    await waitFor(() => expect(within(card('Julian Vance')).getByRole('status')).toHaveTextContent(/generating v3/), slow);
    expect(within(card('Celeste Vance')).getByRole('status')).toHaveTextContent(/generating v1/);
    expect(api.writes()).toEqual([]);
  });

  it('sends one reference job when two Generate buttons are clicked in the same turn', async () => {
    const api = await renderAt('/projects/ninety-days/cast');
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    const celesteGenerate = within(card('Celeste Vance')).getByRole('button', { name: /^Generate v1/ });
    const maraGenerate = within(card('Mara Quell')).getByRole('button', { name: /^Generate v4/ });
    // both clicks land before React renders the first one's disabled state
    celesteGenerate.click();
    maraGenerate.click();
    await waitFor(() => expect(within(card('Celeste Vance')).getByText('v1 ready for review')).toBeInTheDocument(), slow);
    expect(api.writes().filter((w) => w.endsWith('/generate'))).toHaveLength(1);
    expect(within(card('Mara Quell')).getByRole('button', { name: /^Generate v4/ })).toBeEnabled();
  });

  it('holds every other Generate while one reference job runs, keeps approving open, and opens Generate again after it', async () => {
    const api = await renderAt('/projects/ninety-days/cast');
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    fireEvent.click(within(card('Celeste Vance')).getByRole('button', { name: /^Generate v1/ }));
    // the server runs one reference job per project: a second click must not reach it
    const maraGenerate = within(card('Mara Quell')).getByRole('button', { name: /^Generate v4/ });
    expect(maraGenerate).toBeDisabled();
    fireEvent.click(maraGenerate);
    fireEvent.click(within(card('Julian Vance')).getByRole('button', { name: /^Generate v3/ }));
    expect(card('Mara Quell')).toHaveTextContent('One reference generates at a time. Generate opens again when Celeste Vance’s reference is done.');
    expect(within(card('Julian Vance')).getByRole('button', { name: 'Approve v2' })).toBeEnabled();
    await waitFor(() => expect(within(card('Celeste Vance')).getByText('v1 ready for review')).toBeInTheDocument(), slow);
    expect(api.writes().filter((w) => w.endsWith('/generate'))).toHaveLength(1);
    expect(card('Mara Quell')).not.toHaveTextContent('One reference generates at a time');
    fireEvent.click(within(card('Julian Vance')).getByRole('button', { name: /^Generate v3/ }));
    await waitFor(() => expect(within(card('Julian Vance')).getByText('v3 ready for review')).toBeInTheDocument(), slow);
    const [celeste, julian] = ['Celeste Vance', 'Julian Vance'].map((name) => api.characters.find((c) => c.name === name)!.id);
    expect(api.jobs.map((j) => j.items.map((i) => i.itemKey))).toEqual([[celeste], [julian]]);
  });

  it('generates every missing reference with one job from "Generate all", priced by the server', async () => {
    const api = installFakeApi();
    const julian = api.characters.find((c) => c.name === 'Julian Vance')!;
    const celeste = api.characters.find((c) => c.name === 'Celeste Vance')!;
    api.assets = api.assets.filter((a) => a.characterId !== julian.id);
    julian.approvedAssetId = null;
    await renderAt('/projects/ninety-days/cast', api);
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    const all = screen.queryByRole('button', { name: /^Generate all 2\s*up to \$0\.02$/ });
    expect(all, 'one action generates every missing reference').toBeInTheDocument();
    expect(all).toHaveClass('primary');
    fireEvent.click(all!);
    for (const name of ['Julian Vance', 'Celeste Vance']) expect(within(card(name)).getByRole('status')).toHaveTextContent(/generating v1/);
    expect(card('Mara Quell')).toHaveTextContent('Generate opens again when the 2 running references are done.');
    for (const name of ['Julian Vance', 'Celeste Vance']) await waitFor(() => expect(within(card(name)).getByText('v1 ready for review')).toBeInTheDocument(), slow);
    expect(api.jobs.map((j) => j.items.map((i) => i.itemKey))).toEqual([[julian.id, celeste.id]]);
    expect(screen.queryByRole('button', { name: /^Generate all/ })).not.toBeInTheDocument();
  });

  it('says on each card what its own reference may have cost when the "Generate all" job fails', async () => {
    const api = installFakeApi();
    const julian = api.characters.find((c) => c.name === 'Julian Vance')!;
    api.assets = api.assets.filter((a) => a.characterId !== julian.id);
    julian.approvedAssetId = null;
    api.failNextJob('The provider timed out after 60 s');
    await renderAt('/projects/ninety-days/cast', api);
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    fireEvent.click(screen.getByRole('button', { name: /^Generate all 2\s*up to \$0\.02$/ }));
    for (const name of ['Julian Vance', 'Celeste Vance']) {
      const alert = await within(card(name)).findByRole('alert', {}, slow);
      expect(alert, 'each card names its own reference price, not the whole job').toHaveTextContent('It may have been charged up to $0.01; the ledger settles it.');
    }
  });

  it('says which shots use each character, and puts the next step at the top once every reference is approved', async () => {
    const api = installFakeApi();
    api.projects[0].providerMode = 'mock';
    const list = api.documents.find((d) => d.kind === 'shot_list')!;
    list.status = 'approved';
    // Mara is in every shot
    const mara = api.characters.find((c) => c.name === 'Mara Quell')!;
    for (const shot of (list.content as { shots: { castSlugs: string[] }[] }).shots) if (!shot.castSlugs.includes(mara.slug)) shot.castSlugs = [...shot.castSlugs, mara.slug];
    for (const character of api.characters) {
      const asset = { ...api.assets.find((a) => a.kind === 'character_ref')!, id: uid(700 + api.assets.length), characterId: character.id, version: 9, provider: 'mock' };
      api.assets.push(asset);
      character.approvedAssetId = asset.id;
    }
    await renderAt('/projects/ninety-days/cast', api);
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    const celeste = card('Celeste Vance');
    expect(celeste).toHaveTextContent('used in shots 4, 6');
    const shotCount = (list.content as { shots: unknown[] }).shots.length;
    expect(card('Mara Quell'), 'a subject in every shot is counted, not listed').toHaveTextContent(`used in all ${shotCount} shots`);
    expect(celeste).not.toHaveTextContent('In use for every keyframe.');
    expect(celeste).toHaveTextContent('In use for every keyframe that shows them');
    expect(celeste).toHaveTextContent('v9 · free preview');
    expect(celeste).not.toHaveTextContent(/mock/);
    const next = screen.getAllByRole('link', { name: 'Production board' });
    expect(next).toHaveLength(1);
    expect(next[0]).toHaveClass('primary');
    // above the cards, not below the fold
    expect(next[0].compareDocumentPosition(card('Mara Quell')) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('keeps the approved cast visible after a newer bible draft is saved, and names the draft', async () => {
    const api = installFakeApi();
    const approved = api.documents.find((d) => d.kind === 'bible' && d.status === 'approved')!;
    const version = Math.max(...api.documents.filter((d) => d.kind === 'bible').map((d) => d.version)) + 1;
    api.documents.push({ ...approved, id: '00000000-0000-4000-8000-000000009999', version, status: 'draft' });
    await renderAt('/projects/ninety-days/cast', api);
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    expect(within(card('Mara Quell')).getByText('approved v3')).toBeInTheDocument();
    expect(screen.getByText('1 of 3 approved')).toBeInTheDocument();
    expect(screen.getByText(/Newer series guide draft\./).parentElement).toHaveTextContent(`Series guide v${version} is draft; this cast follows approved v${approved.version} until you approve the newer one.`);
  });

  it('approves a stored reference through the server, which owns the stale marking', async () => {
    const api = installFakeApi({ production: 'board' });
    await renderAt('/projects/ninety-days/cast', api);
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    fireEvent.click(within(card('Julian Vance')).getByRole('button', { name: 'Approve v2' }));
    await confirmImpact();
    await waitFor(() => expect(within(card('Julian Vance')).getByText('approved v2')).toBeInTheDocument(), slow);
    const julian = api.characters.find((c) => c.name === 'Julian Vance')!;
    expect(api.requests).toContain(`PATCH /api/characters/${julian.id}/approved-asset`);
    expect(julian.approvedAssetId).toBe(api.assets.find((a) => a.characterId === julian.id && a.version === 2)!.id);
  });

  it('cancelling the impact sheet writes nothing, and a reference changed elsewhere meanwhile is refused with a fresh 409', async () => {
    const api = installFakeApi({ production: 'board' });
    await renderAt('/projects/ninety-days/cast', api);
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    const before = api.requests.length;
    fireEvent.click(within(card('Julian Vance')).getByRole('button', { name: 'Approve v2' }));
    let sheet = (await screen.findByText(/’s reference change will make/, {}, slow)).closest('dialog')!;
    expect(sheet).toHaveTextContent(/^.*Julian Vance’s reference change will make \d+ keyframes and \d+ clips stale\./);
    fireEvent.click(within(sheet).getByText('Cancel'));
    await waitFor(() => expect(screen.queryByText(/’s reference change will make/)).not.toBeInTheDocument());
    expect(api.writes(before)).toEqual([]);

    fireEvent.click(within(card('Julian Vance')).getByRole('button', { name: 'Approve v2' }));
    sheet = (await screen.findByText(/’s reference change will make/, {}, slow)).closest('dialog')!;
    // another tab approves Julian's v1 while the sheet is open
    const julian = api.characters.find((c) => c.name === 'Julian Vance')!;
    julian.approvedAssetId = api.assets.find((a) => a.characterId === julian.id && a.version === 1)!.id;
    fireEvent.click(within(sheet).getByText('Confirm approval'));
    expect(await within(card('Julian Vance')).findByText('v2 was not approved: Julian Vance changed elsewhere meanwhile.', {}, slow)).toBeInTheDocument();
    expect(within(card('Julian Vance')).getByText(/The impact you confirmed is out of date/)).toBeInTheDocument();
    expect(julian.approvedAssetId).toBe(api.assets.find((a) => a.characterId === julian.id && a.version === 1)!.id);
  });

  it('approves a reference with no downstream assets without opening the impact sheet', async () => {
    const api = installFakeApi();
    const original = api.handle;
    api.handle = ((method: string, path: string, body: unknown) => path.endsWith('/impact') && (body as { characterId?: string }).characterId
      ? Promise.resolve(Response.json({ stale: {
        documents: { count: 0, ids: [] }, characters: { count: 0, ids: [] }, shots: { count: 0, ids: [] },
        assets: { character_ref: { count: 0, ids: [] }, keyframe: { count: 0, ids: [] }, end_keyframe: { count: 0, ids: [] }, clip: { count: 0, ids: [] }, episode: { count: 0, ids: [] }, subtitle: { count: 0, ids: [] } },
      }, retired: { characters: { count: 0, ids: [] }, shots: { count: 0, ids: [] } }, added: { shots: [] }, lines: { shots: [] }, history: { documents: [], assets: [] }, subjects: {}, continuity: { episodes: [], changes: [] }, episodeCount: 1, episodeHasPath: true }))
      : original(method, path, body)) as typeof api.handle;
    await renderAt('/projects/ninety-days/cast', api);
    await screen.findByRole('heading', { name: 'Cast references' }, slow);
    fireEvent.click(within(card('Julian Vance')).getByRole('button', { name: 'Approve v2' }));
    expect(screen.queryByRole('dialog', { name: 'Confirm approval impact', hidden: true })).not.toBeInTheDocument();
    await waitFor(() => expect(within(card('Julian Vance')).getByText('approved v2')).toBeInTheDocument(), slow);
  });

  describe('mock fast review', () => {
    const mockApi = () => {
      const api = installFakeApi();
      api.projects[0].providerMode = 'mock';
      return api;
    };

    it('shows the prop description and approved shot usage, and fast-reviews it with the cast', async () => {
      const api = mockApi();
      const prop = { slug: 'watch', name: 'Watch', description: 'Brushed steel case with a cream dial.' };
      const bible = api.documents.find((d) => d.kind === 'bible' && d.status === 'approved');
      if (bible?.kind !== 'bible') throw new Error('Missing approved bible');
      bible.content.props = [prop];
      const list = api.documents.find((d) => d.kind === 'shot_list');
      if (list?.kind !== 'shot_list') throw new Error('Missing shot list');
      list.status = 'approved';
      list.content.shots[0].propSlugs = list.content.shots[2].propSlugs = [prop.slug];
      api.documents.push({ ...list, id: uid(590), version: 2, status: 'draft', content: { shots: list.content.shots.map((shot) => ({ ...shot, propSlugs: [] })) } });
      const row = { ...api.characters[0], id: uid(591), name: prop.name, slug: prop.slug, description: prop, kind: 'prop' as const, approvedAssetId: null };
      api.characters.push(row);
      await renderAt('/projects/ninety-days/cast', api);
      const propCard = await screen.findByRole('article', { name: 'Watch' }, slow);
      // one contact sheet: the prop sits in the cast's grid, after the cast, and says it is a prop
      expect(propCard.parentElement).toBe(card('Mara Quell').parentElement);
      expect([...propCard.parentElement!.children].at(-1)).toBe(propCard);
      const watch = within(propCard);
      expect(watch.getByText('prop')).toBeInTheDocument();
      expect(watch.getByText(prop.description)).toBeInTheDocument();
      expect(watch.getByText('used in shots 1, 3 in this episode')).toBeInTheDocument();
      fireEvent.click(watch.getByRole('button', { name: /^Generate v1/ }));
      await watch.findByRole('button', { name: 'Approve v1' }, slow);
      const batch = screen.getByRole('button', { name: 'Approve 2 references' });
      expect(batch).toHaveClass('primary');
      expect(within(card('Julian Vance')).getByRole('button', { name: 'Approve v2' })).not.toHaveClass('primary');
      const before = api.requests.length;
      fireEvent.click(batch);
      expect(await screen.findByRole('status', {}, slow)).toHaveTextContent('Approved 2 references. Every earlier version is kept.');
      expect(watch.getByText('approved v1')).toBeInTheDocument();
      expect(within(card('Julian Vance')).getByText('approved v2')).toBeInTheDocument();
      expect(within(card('Mara Quell')).getByText('approved v3')).toBeInTheDocument();
      expect(api.writes(before)).toEqual([
        `PATCH /api/characters/${api.characters.find((c) => c.name === 'Julian Vance')!.id}/approved-asset`,
        `PATCH /api/characters/${row.id}/approved-asset`,
      ]);
      expect(screen.queryByRole('button', { name: /^Approve [0-9]+ reference/ })).not.toBeInTheDocument();
    });

    it('stops at the first refusal, says how many were approved and why, and retries only the rest', async () => {
      const api = mockApi();
      const julian = api.characters.find((c) => c.name === 'Julian Vance')!;
      const celeste = api.characters.find((c) => c.name === 'Celeste Vance')!;
      const ref = api.assets.find((a) => a.characterId === julian.id)!;
      api.assets.push({ ...ref, id: '00000000-0000-4000-8000-000000009998', characterId: celeste.id, version: 1 });
      api.failNext(new RegExp(`PATCH .*${celeste.id}/approved-asset`));
      await renderAt('/projects/ninety-days/cast', api);
      await screen.findByRole('heading', { name: 'Cast references' }, slow);
      fireEvent.click(screen.getByRole('button', { name: 'Approve 2 references' }));
      const alert = await screen.findByRole('alert', {}, slow);
      expect(alert).toHaveTextContent('Approved 1 of 2 references.');
      expect(alert).toHaveTextContent('Celeste Vance was not approved:');
      expect(within(card('Julian Vance')).getByText('approved v2')).toBeInTheDocument();
      const before = api.requests.length;
      fireEvent.click(within(alert).getByRole('button', { name: 'Approve 1 remaining' }));
      expect(await screen.findByRole('status', {}, slow)).toHaveTextContent('Approved 1 reference.');
      expect(api.writes(before)).toEqual([`PATCH /api/characters/${celeste.id}/approved-asset`]);
      expect(within(card('Celeste Vance')).getByText('approved v1')).toBeInTheDocument();
    });
  });
});
