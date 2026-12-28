// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { StrictMode, useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useHoldShortcuts, useShortcuts } from '../../src/client/shortcuts';

afterEach(cleanup);

type Phase = 'projects' | 'loading' | 'ready' | 'gone';

/** An app like ours: holds keys while projects load, then a route's screen holds while it loads (both scoped to the route). */
function App({ route, phase }: { route: string; phase: Phase }) {
  useHoldShortcuts(phase === 'projects' ? route : null);
  return phase === 'projects' ? <p>Loading projects…</p> : <Screen route={route} phase={phase} />;
}
/** A screen like the review: a status while it loads, then a shot index that ArrowRight steps and Escape resets. */
function Screen({ route, phase }: { route: string; phase: Phase }) {
  useHoldShortcuts(phase === 'loading' ? route : null);
  return phase === 'ready' ? <Loaded key={route} route={route} /> : phase === 'loading' ? <p>Loading…</p> : null;
}
function Loaded({ route }: { route: string }) {
  const [shot, setShot] = useState(1);
  useShortcuts((key) => {
    if (key === 'ArrowRight') setShot(shot + 1); // reads this render's state, like the review's seek
    else if (key === 'Escape') setShot(1);
    else return false;
    return true;
  }, route);
  return (
    <>
      <output>shot {shot}</output><input aria-label="note" /><textarea aria-label="text" />
      <select aria-label="pick"><option>a</option></select><div aria-label="rich" contentEditable suppressContentEditableWarning><b>bold</b></div>
      <button type="button">play</button><a href="#shot">link</a><details><summary>more</summary></details>
    </>
  );
}

type Ui = {
  to: (phase: Phase, route?: string) => Promise<void>;
  key: (key: string, init?: KeyboardEventInit, target?: Element) => boolean;
  shot: () => string | null | undefined;
};
const mount = async (first: Phase): Promise<Ui> => {
  let route = '/a';
  const view = render(<StrictMode><App route={route} phase={first} /></StrictMode>);
  return {
    // a phase or route change commits, then microtasks run, as between two browser tasks
    to: async (p, r = route) => { route = r; await act(async () => { view.rerender(<StrictMode><App route={route} phase={p} /></StrictMode>); }); },
    // returns whether the key was taken (its default prevented)
    key: (key, init = {}, target = document.body) => { let taken = false; act(() => { taken = !fireEvent.keyDown(target, { key, ...init }); }); return taken; },
    shot: () => view.container.querySelector('output')?.textContent,
  };
};
/** A control of the shown screen, by its label or its text. */
const el = (name: string) => document.querySelector(`[aria-label="${name}"]`) ?? [...document.querySelectorAll('button, a, summary')].find((e) => e.textContent === name)!;

describe('screen shortcuts', () => {
  const rows: { name: string; first: Phase; run: (ui: Ui) => Promise<boolean | void>; shot: string; taken?: boolean }[] = [
    { name: 'a key pressed while the screen loads reaches it once it shows', first: 'loading', run: async (ui) => { ui.key('ArrowRight'); await ui.to('ready'); }, shot: 'shot 2' },
    { name: 'keys held while loading replay in order, each on fresh state', first: 'loading', run: async (ui) => { ui.key('ArrowRight'); ui.key('ArrowRight'); await ui.to('ready'); }, shot: 'shot 3' },
    { name: 'keys held by the app, then by the same route’s screen, all reach that screen', first: 'projects', run: async (ui) => { ui.key('ArrowRight'); await ui.to('loading'); ui.key('ArrowRight'); await ui.to('ready'); }, shot: 'shot 3' },
    { name: 'a key held for route A does not reach route B’s screen', first: 'projects', run: async (ui) => { ui.key('ArrowRight'); await ui.to('projects', '/b'); await ui.to('loading'); await ui.to('ready'); }, shot: 'shot 1' },
    { name: 'a key held for route A is dropped even when route B shows at once', first: 'loading', run: async (ui) => { ui.key('ArrowRight'); await ui.to('ready', '/b'); }, shot: 'shot 1' },
    { name: 'a key on the shown screen is taken and its default prevented', first: 'ready', run: async (ui) => ui.key('ArrowRight'), shot: 'shot 2', taken: true },
    { name: 'a key the screen does not use keeps its default', first: 'ready', run: async (ui) => ui.key('Tab'), shot: 'shot 1', taken: false },
    ...['note', 'text', 'pick', 'rich'].map((name) => ({ name: `an arrow in the ${name} field stays there`, first: 'ready' as const, run: async (ui: Ui) => ui.key('ArrowRight', {}, el(name)), shot: 'shot 1', taken: false })),
    { name: 'an arrow inside rich text stays there', first: 'ready', run: async (ui) => ui.key('ArrowRight', {}, el('rich').firstElementChild!), shot: 'shot 1', taken: false },
    { name: 'Escape still leaves a field', first: 'ready', run: async (ui) => { ui.key('ArrowRight'); return ui.key('Escape', {}, el('note')); }, shot: 'shot 1', taken: true },
    { name: 'Space on a focused button is the button’s', first: 'ready', run: async (ui) => ui.key(' ', {}, el('play')), shot: 'shot 1', taken: false },
    { name: 'Enter on a focused link is the link’s', first: 'ready', run: async (ui) => ui.key('Enter', {}, el('link')), shot: 'shot 1', taken: false },
    { name: 'Space on a focused summary is the summary’s', first: 'ready', run: async (ui) => ui.key(' ', {}, el('more')), shot: 'shot 1', taken: false },
    { name: 'an arrow on a focused button is still a shortcut', first: 'ready', run: async (ui) => ui.key('ArrowRight', {}, el('play')), shot: 'shot 2', taken: true },
    ...(['ctrlKey', 'metaKey', 'altKey'] as const).map((mod) => ({ name: `a ${mod} arrow is the browser’s`, first: 'ready' as const, run: async (ui: Ui) => ui.key('ArrowRight', { [mod]: true }), shot: 'shot 1', taken: false })),
    { name: 'a key held for a screen that never takes keys is dropped, not replayed later', first: 'loading', run: async (ui) => { ui.key('ArrowRight'); await ui.to('gone'); await ui.to('ready'); }, shot: 'shot 1' },
    { name: 'a gone screen takes no keys and holds none for the next', first: 'ready', run: async (ui) => { await ui.to('gone'); ui.key('ArrowRight'); await ui.to('ready'); }, shot: 'shot 1' },
  ];
  it.each(rows)('$name', async ({ first, run, shot, taken }) => {
    const ui = await mount(first);
    const result = await run(ui);
    expect(ui.shot()).toBe(shot);
    if (taken !== undefined) expect(result).toBe(taken);
  });

  it('listens to the page only while a screen holds or takes keys', async () => {
    const add = vi.spyOn(document, 'addEventListener');
    const remove = vi.spyOn(document, 'removeEventListener');
    const keydown = (spy: typeof add) => spy.mock.calls.filter(([type]) => type === 'keydown').length;
    try {
      const ui = await mount('loading');
      expect(keydown(add) - keydown(remove)).toBe(1);
      await ui.to('gone');
      expect(keydown(add) - keydown(remove)).toBe(0);
    } finally {
      add.mockRestore();
      remove.mockRestore();
    }
  });
});
