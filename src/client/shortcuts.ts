import { useLayoutEffect } from 'react';

/** Handles one shortcut key (`KeyboardEvent.key`); returns whether it used it, so the browser's default is skipped. */
export type ShortcutHandler = (key: string) => boolean;

// The page's one keydown listener for screen shortcuts. Holds and handlers name a scope (the route they serve: its
// `stagePath`). While a scope loads, its holders keep the keys pressed meanwhile; its handler gets them in order, one per
// render (each used key re-renders the screen, so the next key meets fresh state). A key reaches only its own scope's
// handler: a route change drops it, and so does every scope that nothing holds once a commit settles.
let handler: { scope: string; onKey: ShortcutHandler } | null = null;
const holders: string[] = []; // one entry per active hold, by scope
let held: { scope: string; key: string }[] = [];
// StrictMode runs a layout effect twice with one render's function: each function gets the held keys once
const replayed = new WeakSet<ShortcutHandler>();
let listening = false;

// layout effects and the re-renders their updates cause run before this, so only keys nobody can take are dropped
const dropUnheld = () => queueMicrotask(() => { held = held.filter((h) => holders.includes(h.scope)); });

/** The key, unless it belongs to the focused control: a chord, text entry (Escape still leaves it), or Space/Enter on a button or link. */
function shortcutKey(event: KeyboardEvent): string | null {
  if (event.metaKey || event.ctrlKey || event.altKey) return null;
  const target = event.target instanceof Element ? event.target : null;
  if (target?.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) return event.key === 'Escape' ? event.key : null;
  if ((event.key === ' ' || event.key === 'Enter') && target?.closest('button, a, summary')) return null;
  return event.key;
}

/**
 * An open sheet (a modal dialog) or popover sits above the screen: Escape belongs to the platform, which closes only the
 * topmost of them. A screen's Escape (such as closing the inspector) waits until none is open.
 */
const topLayerOpen = () => document.querySelector('dialog[open], :popover-open') !== null;

function onKeyDown(event: KeyboardEvent) {
  const key = shortcutKey(event);
  if (key === null || (key === 'Escape' && topLayerOpen())) return;
  if (handler) { if (handler.onKey(key)) event.preventDefault(); }
  else if (holders.length > 0) held.push({ scope: holders[holders.length - 1], key });
}

const listen = () => {
  if (listening) return;
  listening = true;
  document.addEventListener('keydown', onKeyDown);
};
// a handoff (cleanup, then the next setup) is synchronous in one commit, so no key falls in the gap
const stopIfUnused = () => {
  if (handler || holders.length > 0) return;
  listening = false;
  document.removeEventListener('keydown', onKeyDown);
};

/**
 * Gives the `scope` route's shortcut keys to `onKey` from the commit that shows it, including keys pressed while that
 * route was loading (see `useHoldShortcuts`). Pass a function made in render, so it always reads that render's state;
 * `null` takes no keys.
 */
export function useShortcuts(onKey: ShortcutHandler | null, scope: string) {
  useLayoutEffect(() => {
    if (!onKey) return;
    listen();
    handler = { scope, onKey };
    if (!replayed.has(onKey) && held.some((h) => h.scope === scope)) {
      replayed.add(onKey);
      held = held.filter((h) => h.scope === scope);
      while (held.length > 0 && !onKey(held.shift()!.key));
      dropUnheld();
    }
    return () => {
      if (handler?.onKey === onKey) handler = null;
      stopIfUnused();
    };
  }, [onKey, scope]);
}

/** While `scope` is set (the route still loading): keys pressed before its screen can take them wait for that screen's `useShortcuts`. */
export function useHoldShortcuts(scope: string | null) {
  useLayoutEffect(() => {
    if (scope === null) return;
    listen();
    holders.push(scope);
    return () => {
      holders.splice(holders.indexOf(scope), 1);
      dropUnheld();
      stopIfUnused();
    };
  }, [scope]);
}
