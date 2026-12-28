// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi, type FakeApi } from '../support/fakeApi';
import { ninetyDaysId } from '../support/ninetyDays';

// Every screen write (save, generate, approve a document, generate or approve a reference) goes through one owner,
// useMutations. One table drives it through the real screens against the fake /api.
const slow = { timeout: 4000 };
const renderAt = async (stage: 'story' | 'cast') => {
  window.history.replaceState(null, '', `/projects/${ninetyDaysId}/${stage}`);
  vi.resetModules();
  const { default: App } = await import('../../src/client/App');
  render(<StrictMode><App /></StrictMode>);
  await (stage === 'story' ? screen.findByRole('article', {}, slow) : screen.findByRole('heading', { name: 'Cast references' }, slow));
};
const versionsOf = (api: FakeApi, kind: string) => api.documents.filter((d) => d.kind === kind).map((d) => `v${d.version} ${d.status}`);
const toolbar = (text: string) => screen.findByText(text, { selector: 'h1 + span' }, slow);
const card = (name: string) => screen.getByRole('article', { name });
const confirmImpact = async () => {
  const sheet = (await screen.findByText(/This approval will make|’s reference change will make/)).closest('dialog')!;
  fireEvent.click(within(sheet).getByText('Confirm approval'));
};

// the reload after a write reads /characters; nothing else does, so failing it fails only the refresh
const refreshFails = /^GET .*\/characters$/;
const premise = 'A pastry chef marries for money.';
const editPremise = async () => {
  fireEvent.click(screen.getByRole('button', { name: /^Guide/ }));
  fireEvent.change(await screen.findByRole('textbox', { name: 'Premise' }), { target: { value: premise } });
};
const saveV4 = () => fireEvent.click(screen.getByRole('button', { name: 'Save v4' }));

type Row = {
  name: string;
  stage: 'story' | 'cast';
  /** Requests to fail, in order of their first match. */
  fail?: RegExp[];
  act: () => Promise<void> | void;
  /** The alert the row ends on, or null for none. */
  alert: RegExp | null;
  /** Checks after the action (and after Reload when the refresh failed). */
  check: (api: FakeApi, before: number) => Promise<void> | void;
};

const rows: Row[] = [
  {
    name: 'save: write ok, refresh ok',
    stage: 'story', act: async () => { await editPremise(); saveV4(); }, alert: null,
    check: async (api, before) => {
      expect(await toolbar('v4 · draft')).toBeInTheDocument();
      expect(api.writes(before)).toEqual([`POST /api/projects/${ninetyDaysId}/documents`]);
    },
  },
  {
    name: 'save: write fails, so the draft stays and nothing changed',
    stage: 'story', fail: [/^POST .*\/documents$/], act: async () => { await editPremise(); saveV4(); },
    alert: /Series guide was not saved\..*v3 and your edits are unchanged\./,
    check: (api) => {
      expect(screen.getByRole('textbox', { name: 'Premise' })).toHaveValue(premise);
      expect(versionsOf(api, 'bible')).toEqual(['v1 draft', 'v2 draft', 'v3 approved']);
    },
  },
  {
    name: 'save: write ok, refresh fails, so it says saved and Reload writes nothing',
    stage: 'story', fail: [refreshFails], act: async () => { await editPremise(); saveV4(); },
    alert: /Saved as v4, but the screen could not refresh\./,
    check: async (api, before) => {
      expect(await toolbar('v4 · draft')).toBeInTheDocument();
      expect(screen.getByRole('textbox', { name: 'Premise' })).toHaveValue(premise);
      expect(versionsOf(api, 'bible')).toEqual(['v1 draft', 'v2 draft', 'v3 approved', 'v4 draft']);
      expect(api.writes(before)).toEqual([`POST /api/projects/${ninetyDaysId}/documents`]);
    },
  },
  {
    name: 'save: a second click while the first is pending writes nothing',
    stage: 'story', act: async () => { await editPremise(); saveV4(); saveV4(); }, alert: null,
    check: async (api, before) => {
      expect(await toolbar('v4 · draft')).toBeInTheDocument();
      expect(api.writes(before)).toEqual([`POST /api/projects/${ninetyDaysId}/documents`]);
    },
  },
  {
    name: 'generate document: write ok, refresh fails',
    stage: 'story', fail: [refreshFails],
    act: () => {
      fireEvent.click(screen.getByRole('button', { name: /^Guide/ }));
      fireEvent.click(screen.getByRole('button', { name: /^Regenerate/ }));
    },
    alert: /Series guide v4 was written, but the screen could not refresh\./,
    check: async (api, before) => {
      expect(await toolbar('v4 · draft')).toBeInTheDocument();
      expect(versionsOf(api, 'bible')).toEqual(['v1 draft', 'v2 draft', 'v3 approved', 'v4 draft']);
      expect(api.writes(before)).toEqual([`POST /api/projects/${ninetyDaysId}/generate`]);
    },
  },
  {
    name: 'generate document: a second click while the job runs queues nothing',
    stage: 'story',
    act: () => {
      fireEvent.click(screen.getByRole('button', { name: /^Guide/ }));
      fireEvent.click(screen.getByRole('button', { name: /^Regenerate/ }));
      fireEvent.click(screen.getByRole('button', { name: /^Regenerate/ }));
    },
    alert: null,
    check: async (api, before) => {
      expect(await toolbar('v4 · draft')).toBeInTheDocument();
      expect(api.writes(before)).toEqual([`POST /api/projects/${ninetyDaysId}/generate`]);
    },
  },
  {
    name: 'approve document: save and approval ok, both refreshes fail',
    stage: 'story', fail: [refreshFails, refreshFails],
    act: async () => {
      fireEvent.change(screen.getByRole('textbox', { name: 'Beat 03 line, Celeste' }), { target: { value: 'She won’t last a week.' } });
      fireEvent.click(screen.getByRole('button', { name: 'Approve episode script' }));
      await confirmImpact();
    },
    alert: /Episode script v3 was approved, but the screen could not refresh\./,
    check: async (api, before) => {
      expect(await toolbar('v3 · approved')).toBeInTheDocument();
      expect(versionsOf(api, 'script')).toEqual(['v1 draft', 'v2 draft', 'v3 approved']);
      const v3 = api.documents.find((d) => d.kind === 'script' && d.version === 3)!;
      expect(api.writes(before)).toEqual([`POST /api/projects/${ninetyDaysId}/documents`, `PATCH /api/documents/${v3.id}/status`]);
    },
  },
  {
    name: 'generate reference: write ok, refresh fails',
    stage: 'cast', fail: [refreshFails],
    act: () => { fireEvent.click(within(card('Celeste Vance')).getByRole('button', { name: /^Generate v1/ })); },
    alert: /Celeste Vance reference v1 was generated, but the screen could not refresh\./,
    check: async (api, before) => {
      await waitFor(() => expect(within(card('Celeste Vance')).getByText('v1 ready for review')).toBeInTheDocument(), slow);
      expect(within(card('Celeste Vance')).getAllByRole('button', { name: /^v\d/ }).map((b) => b.textContent)).toEqual(['v1']);
      expect(api.writes(before)).toEqual([`POST /api/projects/${ninetyDaysId}/generate`]);
    },
  },
  {
    name: 'approve reference: write ok, refresh fails',
    stage: 'cast', fail: [refreshFails],
    act: async () => { fireEvent.click(within(card('Julian Vance')).getByRole('button', { name: 'Approve v2' })); await confirmImpact(); },
    alert: /Julian Vance reference v2 was approved, but the screen could not refresh\./,
    check: async (api, before) => {
      await waitFor(() => expect(within(card('Julian Vance')).getByText('approved v2')).toBeInTheDocument(), slow);
      const julian = api.characters.find((c) => c.name === 'Julian Vance')!;
      expect(api.writes(before)).toEqual([`PATCH /api/characters/${julian.id}/approved-asset`]);
    },
  },
];

afterEach(() => { cleanup(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('screen writes', () => {
  it.each(rows)('$name', async ({ stage, fail = [], act, alert, check }) => {
    const api = installFakeApi(stage === 'cast' ? { production: 'board' } : {});
    await renderAt(stage);
    const before = api.requests.length;
    fail.forEach((f) => api.failNext(f));
    await act();
    if (alert) {
      const shown = await screen.findByRole('alert', {}, slow);
      await waitFor(() => expect(shown).toHaveTextContent(alert), slow);
      if (alert.source.includes('could not refresh')) {
        // the retry only reloads; `check` asserts no second write
        fireEvent.click(within(shown).getByRole('button', { name: 'Reload' }));
        await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument(), slow);
      }
    } else {
      await waitFor(() => expect(api.writes(before).length).toBeGreaterThan(0), slow);
    }
    await check(api, before);
    if (!alert) expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
});
