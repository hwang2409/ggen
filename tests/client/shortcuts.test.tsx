// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { StrictMode, useState } from 'react';
import { afterEach, describe, expect, it } from 'vitest';
import { useHoldShortcuts, useShortcuts } from '../../src/client/shortcuts';

afterEach(cleanup);

/** A screen like the review: a status while it loads, then a shot index that ArrowRight steps and Escape resets. */
function Screen({ phase }: { phase: 'loading' | 'ready' | 'gone' }) {
  useHoldShortcuts(phase === 'loading');
  return phase === 'ready' ? <Loaded /> : phase === 'loading' ? <p>Loading…</p> : null;
}
function Loaded() {
  const [shot, setShot] = useState(1);
  useShortcuts((key) => {
    if (key === 'ArrowRight') setShot(shot + 1); // reads this render's state, like the review's seek
    else if (key === 'Escape') setShot(1);
    else return false;
    return true;
  });
  return <><output>shot {shot}</output><input aria-label="note" /><button type="button">play</button></>;
}

type Ui = { phase: (p: 'loading' | 'ready' | 'gone') => Promise<void>; key: (key: string, init?: KeyboardEventInit, target?: Element) => boolean; shot: () => string | null | undefined; input: () => Element; button: () => Element };
const mount = async (first: 'loading' | 'ready'): Promise<Ui> => {
  const view = render(<StrictMode><Screen phase={first} /></StrictMode>);
  return {
    // a phase change commits, then microtasks run, as between two browser tasks
    phase: async (p) => { await act(async () => { view.rerender(<StrictMode><Screen phase={p} /></StrictMode>); }); },
    // returns whether the key was taken (its default prevented)
    key: (key, init = {}, target = document.body) => { let taken = false; act(() => { taken = !fireEvent.keyDown(target, { key, ...init }); }); return taken; },
    shot: () => view.container.querySelector('output')?.textContent,
    input: () => view.getByLabelText('note'),
    button: () => view.getByRole('button', { name: 'play' }),
  };
};

describe('screen shortcuts', () => {
  const rows: { name: string; first: 'loading' | 'ready'; run: (ui: Ui) => Promise<boolean | void>; shot: string; taken?: boolean }[] = [
    { name: 'a key pressed while the screen loads reaches it once it shows', first: 'loading', run: async (ui) => { ui.key('ArrowRight'); await ui.phase('ready'); }, shot: 'shot 2' },
    { name: 'keys held while loading replay in order, each on fresh state', first: 'loading', run: async (ui) => { ui.key('ArrowRight'); ui.key('ArrowRight'); await ui.phase('ready'); }, shot: 'shot 3' },
    { name: 'a key on the shown screen is taken and its default prevented', first: 'ready', run: async (ui) => ui.key('ArrowRight'), shot: 'shot 2', taken: true },
    { name: 'a key the screen does not use keeps its default', first: 'ready', run: async (ui) => ui.key('Tab'), shot: 'shot 1', taken: false },
    { name: 'an arrow while typing stays in the field', first: 'ready', run: async (ui) => ui.key('ArrowRight', {}, ui.input()), shot: 'shot 1', taken: false },
    { name: 'Escape still leaves a field', first: 'ready', run: async (ui) => { ui.key('ArrowRight'); return ui.key('Escape', {}, ui.input()); }, shot: 'shot 1', taken: true },
    { name: 'Space on a focused button is the button’s', first: 'ready', run: async (ui) => ui.key(' ', {}, ui.button()), shot: 'shot 1', taken: false },
    { name: 'a modified arrow is the browser’s', first: 'ready', run: async (ui) => ui.key('ArrowRight', { ctrlKey: true }), shot: 'shot 1', taken: false },
    { name: 'a key held for a screen that never takes keys is dropped, not replayed later', first: 'loading', run: async (ui) => { ui.key('ArrowRight'); await ui.phase('gone'); await ui.phase('ready'); }, shot: 'shot 1' },
    { name: 'a gone screen takes no keys and holds none for the next', first: 'ready', run: async (ui) => { await ui.phase('gone'); ui.key('ArrowRight'); await ui.phase('ready'); }, shot: 'shot 1' },
  ];
  it.each(rows)('$name', async ({ first, run, shot, taken }) => {
    const ui = await mount(first);
    const result = await run(ui);
    expect(ui.shot()).toBe(shot);
    if (taken !== undefined) expect(result).toBe(taken);
  });
});
