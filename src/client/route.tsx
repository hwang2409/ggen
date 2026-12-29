import { useLayoutEffect, useSyncExternalStore, type AnchorHTMLAttributes } from 'react';

// Five screens, path-based: `/` and `/projects/:id/<stage>`. The Express server serves the SPA for any path.
export const stages = [
  { key: 'story', label: 'story' },
  { key: 'cast', label: 'cast' },
  { key: 'board', label: 'production' },
  { key: 'review', label: 'review' },
] as const;

export type StageKey = (typeof stages)[number]['key'];
export type Route = { screen: 'start' } | { screen: StageKey; projectId: string } | { screen: 'not-found'; path: string };

export function parseRoute(path: string): Route {
  if (path === '/' || path === '') return { screen: 'start' };
  const match = /^\/projects\/([^/]+)\/([^/]+)\/?$/.exec(path);
  // the board's tab reads "production", so that path opens it too; useRoute then moves the URL to the board's own path
  const stage = stages.find((s) => s.key === match?.[2] || s.label === match?.[2]);
  if (match && stage) return { screen: stage.key, projectId: decodeURIComponent(match[1]) };
  return { screen: 'not-found', path };
}

export const stagePath = (projectId: string, stage: StageKey) => `/projects/${encodeURIComponent(projectId)}/${stage}`;

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
let leaveWarning: string | null = null;
const here = () => window.location.pathname + window.location.search;
const pathOf = (url: string) => url.split('?')[0];
// the URL the screens show, query (`?shot=`) included; back/forward has already moved the URL when `popstate` fires,
// so a cancel restores this one whole. Routes match its pathname.
let shownUrl = here();
const onPopState = () => {
  if (leaveWarning && window.location.pathname !== pathOf(shownUrl) && !window.confirm(leaveWarning)) {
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
  if (path === window.location.pathname) return;
  if (leaveWarning && !window.confirm(leaveWarning)) return;
  window.history.pushState(null, '', path);
  shownUrl = here();
  notify();
}

/** Rewrites the current history entry's query on the same screen: no leave check, no new entry. */
export function replaceUrl(url: string): void {
  window.history.replaceState(null, '', url);
  shownUrl = here();
  notify();
}

/** One query parameter of the URL the screens show (`?shot=`), kept current through navigate, replaceUrl, and back/forward. */
export function useSearchParam(name: string): string | null {
  return new URLSearchParams(useSyncExternalStore(subscribe, () => shownUrl).split('?')[1] ?? '').get(name);
}

export function useRoute(): Route {
  const url = useSyncExternalStore(subscribe, () => shownUrl);
  const route = parseRoute(pathOf(url));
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
