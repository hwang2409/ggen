import type { ReactNode } from 'react';

/** A hard 9:16 frame. Without children it is an empty slot (dashed outline) that can hold a short label. */
export function Frame({ width, label, children }: { width: number; label?: string; children?: ReactNode }) {
  const empty = !children;
  return <div className={empty ? 'frame empty' : 'frame'} style={{ width }} role={label ? 'img' : undefined} aria-label={label}>{children}</div>;
}
