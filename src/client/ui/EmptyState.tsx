import type { ReactNode } from 'react';
import { Frame } from './Frame';

/** One useful action and one example, not a dashboard of disabled chrome. */
export function EmptyState({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="empty-state">
      <div className="flex gap-2" aria-hidden="true">{[0, 1, 2, 3, 4].map((i) => <Frame key={i} width={40} />)}</div>
      <h2 className="text-16 font-medium">{title}</h2>
      {children}
    </div>
  );
}
