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
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  window.addEventListener('popstate', listener);
  return () => { listeners.delete(listener); window.removeEventListener('popstate', listener); };
};

let leaveWarning: string | null = null;

/** While `warning` is set, in-app navigation asks before leaving and the browser warns before unload. */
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
  listeners.forEach((listener) => listener());
}

export function useRoute(): Route {
  return parseRoute(useSyncExternalStore(subscribe, () => window.location.pathname));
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
