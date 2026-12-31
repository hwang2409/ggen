import type { EpisodeSummary } from '../shared';
import { useLayoutEffect, useSyncExternalStore, type AnchorHTMLAttributes } from 'react';

// The Express server serves the SPA for all stage and series paths.
export const stages = [
  { key: 'story', label: 'story' },
  { key: 'cast', label: 'cast' },
  { key: 'board', label: 'production' },
  { key: 'review', label: 'review' },
] as const;

export const episodeStage = (episode: EpisodeSummary) => episode.episodeReady ? 'cut ready' : stages.find((stage) => stage.key === episode.stage)!.label;

export type StageKey = (typeof stages)[number]['key'];
export type Route = { screen: 'start' } | { screen: StageKey | 'episodes'; projectId: string; episode: number | null } | { screen: 'not-found'; path: string };

export function parseRoute(path: string, search = ''): Route {
  if (path === '/' || path === '') return { screen: 'start' };
  const match = /^\/projects\/([^/]+)\/([^/]+)\/?$/.exec(path);
  // the board's tab reads "production", so that path opens it too; useRoute then moves the URL to the board's own path
  const stage = stages.find((s) => s.key === match?.[2] || s.label === match?.[2]);
  if (match && (stage || match[2] === 'episodes')) {
    const raw = new URLSearchParams(search).get('episode');
    const episode = raw === null ? null : Number(raw);
    if (raw !== null && (!/^[1-9]\d*$/.test(raw) || !Number.isSafeInteger(episode))) return { screen: 'not-found', path };
    return { screen: stage?.key ?? 'episodes', projectId: decodeURIComponent(match[1]), episode };
  }
  return { screen: 'not-found', path };
}

export function stagePath(projectId: string, stage: StageKey | 'episodes', episode?: number | null, shot?: string) {
  const query = new URLSearchParams();
  if (episode != null) query.set('episode', String(episode));
  if (shot) query.set('shot', shot);
  return `/projects/${encodeURIComponent(projectId)}/${stage}${query.size ? `?${query}` : ''}`;
}

/** Links within a stage flow keep the URL's episode selection (including the latest-episode default). */
export function useStagePath(projectId: string) {
  const raw = useSearchParam('episode');
  return (stage: StageKey, shot?: string) => stagePath(projectId, stage, raw === null ? null : Number(raw), shot);
}

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
let leaveWarning: string | null = null;
const here = () => window.location.pathname + window.location.search;
const pathOf = (url: string) => url.split('?')[0];
// the URL the screens show, query (`?shot=`) included; back/forward has already moved the URL when `popstate` fires,
// so a cancel restores this one whole. Routes match its pathname.
let shownUrl = here();
const episodeOf = (url: string) => new URLSearchParams(url.split('?')[1] ?? '').get('episode');
const changesScreen = (from: string, to: string) => pathOf(from) !== pathOf(to) || episodeOf(from) !== episodeOf(to);
const onPopState = () => {
  if (leaveWarning && changesScreen(shownUrl, here()) && !window.confirm(leaveWarning)) {
    window.history.pushState(null, '', shownUrl);
    return;
  }
  shownUrl = here();
  notify();
};
const subscribe = (listener: () => void) => {
  if (listeners.size === 0) {
    shownUrl = here();
    window.addEventListener('popstate', onPopState);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) window.removeEventListener('popstate', onPopState);
  };
};

/** While `warning` is set, in-app and back/forward navigation ask before leaving, and the browser warns before unload. */
export function useLeaveGuard(warning: string | null): void {
  // a layout effect, so the guard changes in the same commit as the DOM: a click on the just-saved screen never sees the old warning
  useLayoutEffect(() => {
    if (!warning) return;
    leaveWarning = warning;
    const onUnload = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener('beforeunload', onUnload);
    return () => {
      leaveWarning = null;
      window.removeEventListener('beforeunload', onUnload);
    };
  }, [warning]);
}

export function navigate(path: string): void {
  if (path === here()) return;
  if (leaveWarning && changesScreen(here(), path) && !window.confirm(leaveWarning)) return;
  window.history.pushState(null, '', path);
  shownUrl = here();
  notify();
}

/** Rewrites the current history entry's query on the same screen: no leave check, no new entry. The entry keeps its layer mark. */
export function replaceUrl(url: string): void {
  window.history.replaceState(window.history.state, '', url);
  shownUrl = here();
  notify();
}

type LayerState = { layer?: unknown } | null;

/** Opens a layer of the same screen (`?shot=`) as one new history entry, so back closes it. */
export function openLayer(url: string): void {
  window.history.pushState({ layer: true }, '', url);
  shownUrl = here();
  notify();
}

/**
 * Closes a layer: back over the entry `openLayer` made, so closing leaves no extra entry; a layer the page loaded with
 * (a shared link, a reload) has no entry of its own, so its URL is rewritten to `url` instead.
 */
export function closeLayer(url: string): void {
  if ((window.history.state as LayerState)?.layer) window.history.back();
  else replaceUrl(url);
}

/** One query parameter of the URL the screens show (`?shot=`), kept current through navigate, replaceUrl, and back/forward. */
export function useSearchParam(name: string): string | null {
  return new URLSearchParams(useSyncExternalStore(subscribe, () => shownUrl).split('?')[1] ?? '').get(name);
}

export function useRoute(): Route {
  const url = useSyncExternalStore(subscribe, () => shownUrl);
  const route = parseRoute(pathOf(url), url.slice(pathOf(url).length));
  const canonical = route.screen === 'start' || route.screen === 'not-found' ? null : stagePath(route.projectId, route.screen);
  useLayoutEffect(() => {
    if (canonical && canonical !== pathOf(url)) replaceUrl(canonical + url.slice(pathOf(url).length));
  }, [canonical, url]);
  return route;
}

/** In-app link: plain navigation for clicks, browser default for new-tab/modifier clicks. */
export function Link({ href, onClick, ...rest }: AnchorHTMLAttributes<HTMLAnchorElement> & { href: string }) {
  return (
    <a href={href} {...rest} onClick={(event) => {
      onClick?.(event);
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      navigate(href);
    }} />
  );
}
