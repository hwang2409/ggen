import { useEffect, useSyncExternalStore, type AnchorHTMLAttributes } from 'react';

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
  const stage = stages.find((s) => s.key === match?.[2]);
  if (match && stage) return { screen: stage.key, projectId: decodeURIComponent(match[1]) };
  return { screen: 'not-found', path };
}

export const stagePath = (projectId: string, stage: StageKey) => `/projects/${encodeURIComponent(projectId)}/${stage}`;

const listeners = new Set<() => void>();
const notify = () => listeners.forEach((listener) => listener());
let leaveWarning: string | null = null;
// the path the screens show; back/forward has already moved the URL when `popstate` fires, so a cancel restores this one
let shownPath = window.location.pathname;
const onPopState = () => {
  if (leaveWarning && window.location.pathname !== shownPath && !window.confirm(leaveWarning)) {
    window.history.pushState(null, '', shownPath);
    return;
  }
  shownPath = window.location.pathname;
  notify();
};
const subscribe = (listener: () => void) => {
  if (listeners.size === 0) {
    shownPath = window.location.pathname;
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
  useEffect(() => {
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
  shownPath = window.location.pathname; // `path` may carry a query (`?shot=`); routes match the pathname
  notify();
}

export function useRoute(): Route {
  return parseRoute(useSyncExternalStore(subscribe, () => shownPath));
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
