// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DriftPanel, type FixAction } from '../../src/client/screens/production/DriftCheck';
import type { SpendSummary } from '../../src/client/data/fixtures';
import { keyframeFixInstruction, type Asset, type DriftCheck, type EstimateResponse } from '../../src/shared';

afterEach(cleanup);

const PREFILL = 'Make the candle unlit: no flame, no glow, dark wick. Change nothing else.';
const REJECTED = 'The provider content check rejected this edit. Change the edit instruction before regenerating.';
const check: DriftCheck = { state: 'done', verdict: 'differs', findings: [{ kind: 'prop', source: 'keyframe', text: 'A lit candle is already in the keyframe.' }], checkedAt: '2026-12-30T09:00:00.000Z' } as DriftCheck;
const asset = {
  episodeId: 'e', id: 'k1', projectId: 'p', characterId: null, shotId: 's', kind: 'keyframe', version: 1, provider: 'fal', model: null, sourceUrl: null,
  mime: 'image/png', width: 720, height: 1280, durationSeconds: null, prompt: null, seed: null, costUsdMicros: 40_000, metadata: null, driftCheck: check,
  staleAt: null, createdAt: '2026-12-30T09:00:00.000Z',
} satisfies Asset;
const spend: SpendSummary = {
  settledUsdMicros: 0, reservedUsdMicros: 0, openReservations: 0, plannedCapUsdMicros: 25_000_000, hardCapUsdMicros: 25_000_000,
  paidDisabled: false, pausedBy: null, callsByModel: [], unattributedUsdMicros: 0,
};
const estimateOf = (blockedReason?: string): EstimateResponse => ({
  kind: 'keyframe', provider: 'fal', model: 'edit', calls: 2, perCallUsdMicros: [100_000, 6_000], maxReservationUsdMicros: blockedReason ? 0 : 106_000,
  spend: { settledUsdMicros: 0, reservedUsdMicros: 0, availableToPlannedUsdMicros: 25_000_000, availableToHardUsdMicros: 25_000_000 }, wouldExceedCap: false,
  ...(blockedReason ? { blockedReason } : {}),
});

describe('Fix with edit', () => {
  it('opens on an instruction the content check rejected, and runs once the instruction changes', async () => {
    const run = vi.fn();
    // the server refuses the prefill, which the content check rejected before, and prices any other instruction
    const estimate = vi.fn(async (instruction: string) => estimateOf(instruction === PREFILL ? REJECTED : undefined));
    const fix: FixAction = { prefill: PREFILL, estimate, run, disabled: false };
    render(<DriftPanel subject="keyframe" asset={asset} check={check} redraw={null} reclip={null} fix={fix} recheck={null} provider="fal" spend={spend} busy={false} checking={false} />);

    const open = screen.getByRole('button', { name: /^Fix with edit/ });
    await waitFor(() => expect(estimate).toHaveBeenCalledWith(PREFILL));
    await act(async () => {});
    expect(open, 'a rejected instruction still opens the editor to change it').toBeEnabled();
    fireEvent.click(open);
    await waitFor(() => expect(screen.getByText(REJECTED)).toBeInTheDocument());
    expect(screen.getByRole('button', { name: /^Run edit/ })).toBeDisabled();

    fireEvent.change(screen.getByRole('textbox', { name: /Edit instruction/ }), { target: { value: 'Put out the candle flame. Change nothing else.' } });
    await waitFor(() => expect(screen.getByRole('button', { name: /^Run edit/ })).toBeEnabled());
    expect(screen.queryByText(REJECTED)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /^Run edit/ }));
    expect(run).toHaveBeenCalledExactlyOnceWith('Put out the candle flame. Change nothing else.');
  });
});

describe('end frame check', () => {
  const end = { ...asset, id: 'e1', kind: 'end_keyframe' } satisfies Asset;
  const shot = { castSlugs: ['hina'], endState: 'Hina ends with both arms raised, the kite high above her.', propStates: [{ slug: 'kite', state: 'rolled up in her hands', endState: 'flying high above her' }] };
  const findings: NonNullable<DriftCheck['findings']> = [
    { kind: 'action', source: 'end_keyframe', text: 'The end frame is the same as the start frame: it does not show the end position.' },
    { kind: 'prop', source: 'end_keyframe', text: 'Red Kite: the shot says flying high above her at the end.' },
  ];
  const differs = { state: 'done', verdict: 'differs', findings, checkedAt: '2026-12-30T09:00:00.000Z' } as DriftCheck;

  it('prefills the edit of an end frame toward the closing moment: the end position and each prop end state', () => {
    expect(keyframeFixInstruction(findings, shot, [{ slug: 'hina', name: 'Hina' }], [{ slug: 'kite', name: 'Red Kite' }], 'closing')).toBe(
      'Show the end position: Hina ends with both arms raised, the kite high above her. Show the Red Kite as the shot writes it at the end: flying high above her. Change nothing else.');
  });

  it('offers Fix with edit on an end frame its check found different, with its findings and prefill', async () => {
    const estimate = vi.fn(async () => estimateOf());
    const fix: FixAction = { prefill: 'Show the end position: Hina ends with both arms raised. Change nothing else.', estimate, run: vi.fn(), disabled: false };
    render(<DriftPanel subject="end_keyframe" asset={{ ...end, driftCheck: differs }} check={differs} redraw={null} reclip={null} fix={fix} recheck={null} provider="fal" spend={spend} busy={false} checking={false} />);

    expect(screen.queryByRole('region', { name: 'End frame v1 check' })).toHaveTextContent('End frame differs from the shot');
    expect(screen.getByText(findings[0].text)).toBeInTheDocument();
    const open = screen.queryByRole('button', { name: /^Fix with edit/ });
    expect(open, 'a differing end frame offers the edit').toBeInTheDocument();
    await waitFor(() => expect(estimate).toHaveBeenCalled());
    fireEvent.click(open!);
    expect(screen.getByRole('textbox', { name: /Edit instruction/ })).toHaveValue(fix.prefill);
    expect(screen.getByText(/Edits end frame v1/)).toBeInTheDocument();
  });

  it('shows an end frame with no check as not checked, and runs Check end frame at its price', async () => {
    const run = vi.fn();
    const estimate = vi.fn(async () => ({ ...estimateOf(), kind: 'end_keyframe_check' as const, calls: 1, perCallUsdMicros: [36_000], maxReservationUsdMicros: 36_000 }));
    render(<DriftPanel subject="end_keyframe" asset={{ ...end, driftCheck: null }} check={null} redraw={null} reclip={null} recheck={{ estimate, run }} provider="fal" spend={spend} busy={false} checking={false} />);

    expect(screen.queryByRole('region', { name: 'End frame v1 check' })).toHaveTextContent('Not checked');
    const button = screen.queryByRole('button', { name: /^Check end frame/ });
    expect(button, 'an unchecked end frame offers its check').toBeInTheDocument();
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button!);
    expect(run).toHaveBeenCalledOnce();
  });
});
