import { useLayoutEffect } from 'react';

/** Handles one shortcut key (`KeyboardEvent.key`); returns whether it used it, so the browser's default is skipped. */
export type ShortcutHandler = (key: string) => boolean;

// The page's one keydown listener for screen shortcuts. A screen that is still loading holds the keys pressed
// meanwhile; the loaded screen's handler gets them in order, one per render (each used key re-renders the screen,
// so the next key meets fresh state). What is left once nothing holds and no handler took it is dropped.
let handler: ShortcutHandler | null = null;
let replayedTo: ShortcutHandler | null = null;
let holders = 0;
let held: string[] = [];
let listening = false;

// layout effects and the re-renders their updates cause run before this, so only keys nobody can take are dropped
const dropUnlessHeld = () => queueMicrotask(() => { if (holders === 0) held = []; });

/** The key, unless it belongs to the focused control: a chord, text entry (Escape still leaves it), or Space/Enter on a button or link. */
function shortcutKey(event: KeyboardEvent): string | null {
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.matches('input, textarea, select, [contenteditable]')) return event.key === 'Escape' ? event.key : null;
  if ((event.key === ' ' || event.key === 'Enter') && target?.matches('button, a, summary')) return null;
  return event.key;
}

function onKeyDown(event: KeyboardEvent) {
  const key = shortcutKey(event);
  if (key === null) return;
  if (handler) { if (handler(key)) event.preventDefault(); }
  else if (holders > 0) held.push(key);
}

const listen = () => {
  if (listening) return;
  listening = true;
  document.addEventListener('keydown', onKeyDown);
};

/**
 * Gives the screen's shortcut keys to `onKey` from the commit that shows it, including keys pressed while it was loading
 * (see `useHoldShortcuts`). Pass a function made in render, so it always reads that render's state; `null` takes no keys.
 */
export function useShortcuts(onKey: ShortcutHandler | null) {
  useLayoutEffect(() => {
    if (!onKey) return;
    listen();
    handler = onKey;
    // StrictMode mounts an effect twice with one render's function: replay to each render once
    if (held.length > 0 && replayedTo !== onKey) {
      replayedTo = onKey;
      while (held.length > 0 && !onKey(held.shift()!));
      dropUnlessHeld();
    }
    return () => { if (handler === onKey) handler = null; };
  }, [onKey]);
}

/** On while a screen loads: keys pressed before it can take them wait for its `useShortcuts` instead of being lost. */
export function useHoldShortcuts(on: boolean) {
  useLayoutEffect(() => {
    if (!on) return;
    listen();
    holders += 1;
    return () => {
      holders -= 1;
      dropUnlessHeld();
    };
  }, [on]);
}
