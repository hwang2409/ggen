// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { installFakeApi, type FakeApi } from '../support/fakeApi';
import { ninetyDaysId } from '../support/ninetyDays';
import type { SpendVariant } from '../support/ninetyDaysProduction';

// A free project switches to paid AI from its story label or the header chip, behind one priced confirmation.
const renderAt = async (path: string, api: FakeApi) => {
  window.history.replaceState(null, '', path.replace('/projects/ninety-days/', `/projects/${ninetyDaysId}/`));
  vi.resetModules();
  const { default: App } = await import('../../src/client/App');
  render(<StrictMode><App /></StrictMode>);
  return api;
};
const slow = { timeout: 10_000 };
/** The ninety-days story as a free project whose documents the free preview wrote, on a machine with a fal.ai key. */
const freeProject = (spend: SpendVariant = 'normal') => {
  const api = installFakeApi({ spend });
  api.projects[0] = { ...api.projects[0], providerMode: 'mock' };
  for (const kind of ['bible', 'script', 'shot_list']) Object.assign(api.queueJob(kind, [kind], '2026-12-28T07:00:00.000Z'), { status: 'complete', phase: 'complete' });
  api.falKeyPresent = true;
  return api;
};
/** The sheet, found by its title (jsdom keeps a native <dialog> out of the accessibility tree). */
const sheet = async (title: string) => (await screen.findByText(title, { selector: '.sheet-h h2' }, slow)).closest('dialog')!;
/** A button inside a sheet, by its text (the closed-dialog accessibility gap again). */
const inSheet = (dialog: HTMLElement, text: string) => within(dialog).getByText(text, { selector: 'button' });
const label = () => screen.findByRole('note', { name: 'Placeholder story' }, slow);
const patches = (api: FakeApi, from: number) => api.writes(from).filter((w) => w.startsWith('PATCH /api/projects/'));

beforeEach(() => { vi.useFakeTimers(); vi.stubGlobal('jest', { advanceTimersByTime: (ms: number) => vi.advanceTimersByTime(ms) }); });
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); window.history.replaceState(null, '', '/'); });

describe('switch a project to AI writing', () => {
  it('opens a priced confirmation from the placeholder label; cancel writes nothing', async () => {
    const api = await renderAt('/projects/ninety-days/story', freeProject());
    const note = await label();
    expect(note).toHaveTextContent('Placeholder story, written without AI, for trying the workflow. Use AI writing for a real script.');
    const before = api.requests.length;
    fireEvent.click(within(note).getByRole('button', { name: /^Switch to AI writing\s*about \$0\.08 per episode$/ }));
    const ask = await sheet('Switch to AI writing');
    expect(ask).toHaveTextContent('Use paid AI generation (fal.ai) for this project? Each generate button then spends real money from the $22 plan.');
    await waitFor(() => expect(ask).toHaveTextContent('Rewrite this story with AIabout $0.08'), slow);
    expect(ask).toHaveTextContent('Spent so far, all projects$3.92');
    expect(ask).toHaveTextContent('Hard cap$25.00');
    fireEvent.click(inSheet(ask, 'Keep free local preview'));
    expect(api.writes(before), 'cancel sends nothing').toEqual([]);
    expect(api.projects[0].providerMode).toBe('mock');
  });

  it('titles the sheet from the header chip for frames and clips too, and from the label for writing', async () => {
    await renderAt('/projects/ninety-days/story', freeProject());
    fireEvent.click(await screen.findByRole('button', { name: 'Free local preview. Change how this project generates' }, slow));
    const fromChip = await sheet('Use paid AI (fal.ai)');
    expect(fromChip, 'the chip switches every generate button, so its sheet does not say "writing"').toHaveAttribute('aria-label', 'Use paid AI (fal.ai)');
    fireEvent.click(inSheet(fromChip, 'Keep free local preview'));
    fireEvent.click(within(await label()).getByRole('button', { name: /^Switch to AI writing/ }));
    expect(await sheet('Switch to AI writing')).toHaveAttribute('aria-label', 'Switch to AI writing');
  });

  it('switches with one PATCH and starts nothing paid until the priced rewrite is clicked', async () => {
    const api = await renderAt('/projects/ninety-days/story', freeProject());
    fireEvent.click(within(await label()).getByRole('button', { name: /^Switch to AI writing/ }));
    const ask = await sheet('Switch to AI writing');
    const before = api.requests.length;
    const confirm = inSheet(ask, 'Use paid AI (fal.ai)');
    await waitFor(() => expect(confirm).toBeEnabled(), slow);
    fireEvent.click(confirm);
    const done = await sheet('This project now uses paid AI');
    expect(done).toHaveTextContent('Nothing was rewritten and nothing was charged.');
    expect(api.writes(before)).toEqual([`PATCH /api/projects/${ninetyDaysId}`]);
    expect(api.projects[0].providerMode).toBe('fal');
    fireEvent.click(inSheet(done, 'Back to the story'));
    // the chip and the label follow the switch; the rewrite carries the server's paid price
    expect(screen.getByRole('button', { name: /^Paid AI \(fal\.ai\)\. Change how this project generates$/ })).toBeInTheDocument();
    const rewrite = await within(await label()).findByRole('button', { name: /^Rewrite with AI\s*up to \$0\.01$/ }, slow);
    expect(await label()).toHaveTextContent('This project now uses paid AI: rewrite it for a real script.');
    expect(api.writes(before).filter((w) => w.includes('/generate')), 'nothing paid starts on its own').toEqual([]);
    fireEvent.click(rewrite);
    await waitFor(() => expect(api.writes(before).filter((w) => w.includes('/generate'))).toHaveLength(1), slow);
  });

  it('blocks the switch with the reason while paid generation is paused or the planned cap is reached', async () => {
    for (const [variant, reason] of [['paused', /^Paid generation is paused/], ['stop', /^Planned spend reached: \$22\.00 of \$22\. Paid generation is off\./]] as const) {
      const api = await renderAt('/projects/ninety-days/story', freeProject(variant));
      fireEvent.click(within(await label()).getByRole('button', { name: /^Switch to AI writing/ }));
      const ask = await sheet('Switch to AI writing');
      await waitFor(() => expect(ask.querySelector('[role="status"]')).toHaveTextContent(reason), slow);
      expect(inSheet(ask, 'Use paid AI (fal.ai)')).toBeDisabled();
      expect(patches(api, 0)).toEqual([]);
      cleanup();
    }
  });

  it('blocks the switch on a machine without a fal.ai key, and says how to fix it', async () => {
    const api = freeProject();
    api.falKeyPresent = false;
    await renderAt('/projects/ninety-days/story', api);
    fireEvent.click(within(await label()).getByRole('button', { name: /^Switch to AI writing/ }));
    const ask = await sheet('Switch to AI writing');
    await waitFor(() => expect(ask.querySelector('[role="status"]')).toHaveTextContent('fal.ai is not set up on this machine: add FAL_AI_KEY to .env and restart the app.'), slow);
    expect(inSheet(ask, 'Use paid AI (fal.ai)')).toBeDisabled();
  });

  it('keeps generate off after a switch until the prices of the new mode arrive: no paid job from a "$0 · free" label', async () => {
    const api = freeProject();
    // every estimate after the switch waits here, as a slow reload would
    let switched = false;
    let release = () => {};
    const held = new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('the held estimates were never released within 20 s')), 20_000);
      release = () => { clearTimeout(deadline); resolve(); };
    });
    const handle = api.handle;
    api.handle = ((method: string, path: string, body: unknown) => {
      if (method === 'PATCH') switched = true;
      return switched && path.endsWith('/estimate') ? held.then(() => handle(method, path, body)) : handle(method, path, body);
    }) as typeof api.handle;
    try {
      await renderAt('/projects/ninety-days/story', api);
      fireEvent.click(within(await label()).getByRole('button', { name: /^Switch to AI writing/ }));
      const confirm = inSheet(await sheet('Switch to AI writing'), 'Use paid AI (fal.ai)');
      await waitFor(() => expect(confirm).toBeEnabled(), slow);
      const before = api.requests.length;
      fireEvent.click(confirm);
      fireEvent.click(inSheet(await sheet('This project now uses paid AI'), 'Back to the story'));
      const rewrite = await within(await label()).findByRole('button', { name: /^Rewrite with AI/ }, slow);
      expect(rewrite, 'the free prices are still on screen: a click here would queue a paid job').toBeDisabled();
      expect(screen.getByText('Reading the paid AI prices. Generate opens when they arrive.')).toBeInTheDocument();
      fireEvent.click(rewrite);
      expect(api.writes(before).filter((w) => w.endsWith('/generate'))).toEqual([]);
      release();
      await waitFor(() => expect(rewrite).toHaveAccessibleName(/^Rewrite with AI\s*up to \$0\.01$/), slow);
      expect(rewrite).toBeEnabled();
      expect(screen.queryByText(/^Reading the paid AI prices/)).toBeNull();
    } finally {
      release();
      await held.catch(() => undefined);
    }
  });

  it('says a paid job already running finishes and is charged when the project switches back to free', async () => {
    const api = installFakeApi();
    api.queueJob('character_ref', ['sora']);
    await renderAt('/projects/ninety-days/review', api);
    fireEvent.click(await screen.findByRole('button', { name: 'Paid AI (fal.ai). Change how this project generates' }, slow));
    const ask = await sheet('Switch to the free local preview');
    await waitFor(() => expect(ask).toHaveTextContent('nothing is regenerated. The paid job already running finishes on paid AI and is still charged.'), slow);
    cleanup();
    // with nothing paid running, the sheet does not mention it
    const idle = installFakeApi();
    await renderAt('/projects/ninety-days/review', idle);
    const chip = await screen.findByRole('button', { name: 'Paid AI (fal.ai). Change how this project generates' }, slow);
    const before = idle.requests.length;
    fireEvent.click(chip);
    const quiet = await sheet('Switch to the free local preview');
    await waitFor(() => expect(idle.requests.slice(before).filter((r) => r.endsWith('/jobs')), 'the sheet reads the project\'s jobs').toHaveLength(1), slow);
    expect(quiet).not.toHaveTextContent('already running');
  });

  it('switches a paid project back to free from the header chip', async () => {
    const api = installFakeApi();
    await renderAt('/projects/ninety-days/story', api);
    fireEvent.click(await screen.findByRole('button', { name: 'Paid AI (fal.ai). Change how this project generates' }, slow));
    const ask = await sheet('Switch to the free local preview');
    const before = api.requests.length;
    fireEvent.click(inSheet(ask, 'Use free local preview'));
    await waitFor(() => expect(api.projects[0].providerMode).toBe('mock'), slow);
    expect(api.writes(before)).toEqual([`PATCH /api/projects/${ninetyDaysId}`]);
    expect(await screen.findByRole('button', { name: 'Free local preview. Change how this project generates' }, slow)).toBeInTheDocument();
  });
});
