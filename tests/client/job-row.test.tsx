// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { JobRow } from '../../src/client/screens/production/JobRow';
import type { Job } from '../../src/client/data/production';

afterEach(cleanup);

const assembly = (status: 'queued' | 'generating'): Job => ({
  id: 'job-1', type: 'assemble', subtitleMode: 'required', provider: 'local', model: null, status: status === 'queued' ? 'queued' : 'running',
  progressCurrent: 0, progressTotal: 11, items: [{ shotId: 'episode', status, error: null }], attempt: 1, reservedUsdMicros: 0,
  createdAt: '2026-12-28T09:00:00.000Z', finishedAt: null, error: null,
});

describe('JobRow', () => {
  it('names a waiting assembly "queued" beside its Cancel queued, and "assembling" once it runs, with nothing left to cancel', () => {
    const { rerender } = render(<JobRow job={assembly('queued')} views={[]} now={Date.parse('2026-12-28T09:00:05.000Z')} locked={false} onCancelQueued={() => {}} />);
    const row = screen.getByRole('region', { name: 'Running job' });
    expect(row, 'the state and the button say the same thing').toHaveTextContent(/^queued/);
    expect(screen.getByRole('button', { name: 'Cancel queued' })).toBeInTheDocument();
    expect(row, 'a waiting assembly is not cutting yet').toHaveTextContent('next: cutting approved clips and burning subtitles');
    expect(row).not.toHaveTextContent(/now:/);
    // an assembly is one cut, not one item per shot: no "done 0 of 11"
    expect(row).not.toHaveTextContent(/done/);
    rerender(<JobRow job={assembly('generating')} views={[]} now={Date.parse('2026-12-28T09:00:05.000Z')} locked={false} onCancelQueued={() => {}} />);
    expect(row).toHaveTextContent(/^assembling/);
    expect(row).toHaveTextContent('now: cutting approved clips and burning subtitles');
    expect(row).not.toHaveTextContent(/done/);
    expect(screen.queryByRole('button', { name: 'Cancel queued' })).not.toBeInTheDocument();
  });
});
