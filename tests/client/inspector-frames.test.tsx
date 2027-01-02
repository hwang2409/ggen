// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { Inspector, type InspectorActions, type InspectorKind } from '../../src/client/screens/production/Inspector';
import type { SpendSummary } from '../../src/client/data/fixtures';
import type { Production } from '../../src/client/data/production';
import type { BoardShot, Job } from '../../src/shared/board';
import { frameSteps, primaryStep } from '../../src/client/screens/production/model';
import { shotViews } from '../../src/shared/progress';
import { CONTENT_REJECTION_TITLE } from '../../src/shared/provider-errors';
import type { Asset, BibleInput, DriftCheck, EstimateResponse } from '../../src/shared';

// The inspector's steps per frame kind (keyframe, end frame, clip) as the user sees them: each control's name and state,
// the lock lines, the check panels, and the alerts. Pinned before the inspector's frame state moved into `frameSteps`.
afterEach(cleanup);

const before = '2026-12-30T00:00:00.000Z';
const shotWritten = '2026-12-30T01:00:00.000Z';
const after = '2026-12-30T02:00:00.000Z';
const content = {
  ordinal: 1, durationSeconds: 3, framing: 'wide', locationSlug: 'dock', castSlugs: [], action: 'The ferry clears the gate.',
  imagePrompt: 'A ferry at a flood gate.', motionPrompt: 'The ferry moves forward.', continuityNotes: 'Night.', dialogue: null,
} as unknown as BoardShot['content'];
const differs = (source: 'keyframe' | 'end_keyframe' | 'clip'): DriftCheck => ({
  state: 'done', verdict: 'differs', findings: [{ kind: 'prop', source, text: 'A lit candle is already in the frame.' }], checkedAt: before,
} as DriftCheck);
const asset = (id: string, kind: Asset['kind'], extra: Partial<Asset> = {}): Asset => ({
  episodeId: 'e', id, projectId: 'p', characterId: null, shotId: 'shot-1', kind, version: 1, provider: 'fal', model: null, sourceUrl: null,
  mime: kind === 'clip' ? 'video/mp4' : 'image/png', width: 720, height: 1280, durationSeconds: kind === 'clip' ? 3 : null, prompt: null, seed: null,
  costUsdMicros: 40_000, metadata: null, driftCheck: null, staleAt: null, createdAt: before, ...extra,
});
const shot = (extra: Partial<BoardShot> & { endState?: string } = {}): BoardShot => {
  const { endState, ...rest } = extra;
  return {
    id: 'shot-1', projectId: 'p', episodeId: 'e', ordinal: 1, durationSeconds: 3, content: { ...content, ...(endState ? { endState } : {}) },
    approvedKeyframeAssetId: null, approvedEndKeyframeAssetId: null, dismissedEndKeyframeAssetId: null, approvedClipAssetId: null,
    staleAt: null, clipCurrent: false, createdAt: before, updatedAt: shotWritten, ...rest,
  } as BoardShot;
};
const failedJob = (type: Job['type'], rejectedSource: NonNullable<Job['items'][number]['rejectedSource']>): Job => ({
  id: `job-${type}`, type, subtitleMode: 'required', provider: 'fal', model: null, status: 'complete', progressCurrent: 0, progressTotal: 1, attempt: 1,
  reservedUsdMicros: 0, createdAt: after, finishedAt: after, error: null,
  items: [{ shotId: 'shot-1', status: 'failed', error: { title: CONTENT_REJECTION_TITLE, cause: 'Rejected.', mayHaveBeenCharged: false, contentRejected: true }, rejectedSource }],
});
const runningJob = (type: Job['type']): Job => ({
  ...failedJob(type, {}), status: 'running', finishedAt: null, items: [{ shotId: 'shot-1', status: 'generating', error: null }],
});
const spend: SpendSummary = {
  settledUsdMicros: 0, reservedUsdMicros: 0, openReservations: 0, plannedCapUsdMicros: 25_000_000, hardCapUsdMicros: 25_000_000,
  paidDisabled: false, pausedBy: null, callsByModel: [], unattributedUsdMicros: 0,
};
const price: Record<InspectorKind, number> = { keyframe: 40_000, end_keyframe: 40_000, clip: 100_000, clip_check: 6_000, end_keyframe_check: 6_000 };
const estimateOf = (kind: InspectorKind, blockedReason?: string): EstimateResponse => ({
  kind, provider: 'fal', model: 'm', calls: 1, perCallUsdMicros: [price[kind]], maxReservationUsdMicros: blockedReason ? 0 : price[kind],
  spend: { settledUsdMicros: 0, reservedUsdMicros: 0, availableToPlannedUsdMicros: 25_000_000, availableToHardUsdMicros: 25_000_000 }, wouldExceedCap: false,
  ...(blockedReason ? { blockedReason } : {}),
});
const bible = { characters: [], props: [], locations: [{ slug: 'dock', name: 'dock, night' }] } as unknown as BibleInput;
const noWaits: Record<'keyframe' | 'end_keyframe' | 'clip', string | null> = { keyframe: null, end_keyframe: null, clip: null };

type FrameCase = {
  shot: BoardShot;
  assets: Asset[];
  jobs?: Job[];
  /** Per generate kind, the server's refusal of that kind. */
  blocked?: Partial<Record<InspectorKind, string>>;
  waits?: Partial<typeof noWaits>;
  checking?: Partial<{ clip: boolean; end_keyframe: boolean }>;
};

const k1 = (extra: Partial<Asset> = {}) => asset('kf-1', 'keyframe', extra);
const approvedKeyframe = { approvedKeyframeAssetId: 'kf-1' };
const END = 'The bow is past the gate.';
const WAIT = 'New keyframe opens again when the running job is done.';

/** The cases, per frame kind, the inspector's steps are pinned on. */
const frameCases: Record<string, FrameCase> = {
  'keyframe: locked by the server': { shot: shot(approvedKeyframe), assets: [k1({ driftCheck: differs('keyframe') })], blocked: { keyframe: 'Paid generation is paused.' } },
  'keyframe: waits on the running keyframe job': { shot: shot(approvedKeyframe), assets: [k1({ driftCheck: differs('keyframe') })], waits: { keyframe: WAIT } },
  'keyframe: content-rejected, unchanged': { shot: shot(), assets: [], jobs: [failedJob('keyframe', { shot: content })] },
  'keyframe: the estimate says the same request was content-rejected': { shot: shot(), assets: [], blocked: { keyframe: `${CONTENT_REJECTION_TITLE}. Edit the shot.` } },
  'clip: locked by the server': { shot: shot({ ...approvedKeyframe, approvedClipAssetId: 'clip-1', clipCurrent: true }), assets: [k1(), asset('clip-1', 'clip', { driftCheck: differs('clip') })], blocked: { clip: 'Paid generation is paused.' } },
  'clip: content-rejected, unchanged': { shot: shot(approvedKeyframe), assets: [k1()], jobs: [failedJob('clip', { shot: content, keyframe: { assetId: 'kf-1' } })] },
  'clip: waits for a current end frame': {
    shot: shot({ ...approvedKeyframe, approvedEndKeyframeAssetId: 'end-1', endState: END }),
    assets: [k1(), asset('end-1', 'end_keyframe', { staleAt: after }), asset('clip-1', 'clip', { createdAt: after, driftCheck: { ...differs('clip'), endState: END } as DriftCheck })],
  },
  'clip: outdated check': {
    shot: shot({ ...approvedKeyframe, approvedClipAssetId: 'clip-1', clipCurrent: true }),
    assets: [k1(), asset('clip-1', 'clip', { driftCheck: { ...differs('clip'), endState: 'An end position the shot no longer has.' } as DriftCheck })],
  },
  'clip: outdated check while a check runs': {
    shot: shot({ ...approvedKeyframe, approvedClipAssetId: 'clip-1', clipCurrent: true }),
    assets: [k1(), asset('clip-1', 'clip', { driftCheck: { ...differs('clip'), endState: 'An end position the shot no longer has.' } as DriftCheck })],
    checking: { clip: true },
  },
  'clip: an older clip is not the checked one': {
    shot: shot({ ...approvedKeyframe, approvedClipAssetId: 'clip-1', clipCurrent: true }),
    assets: [k1(), asset('clip-1', 'clip', { version: 1 }), asset('clip-2', 'clip', { version: 2, createdAt: after })],
  },
  'clip: the newest current clip is offered its check': {
    shot: shot(approvedKeyframe), assets: [k1(), asset('clip-1', 'clip', { version: 1 }), asset('clip-2', 'clip', { version: 2, createdAt: after })],
  },
  'clip: the shot is in a running keyframe job': {
    shot: shot({ ...approvedKeyframe, approvedClipAssetId: 'clip-1', clipCurrent: true }),
    assets: [k1({ driftCheck: differs('keyframe') }), asset('clip-1', 'clip', { driftCheck: differs('clip') })], jobs: [runningJob('keyframe')],
  },
  'end frame: locked by the server': {
    shot: shot({ ...approvedKeyframe, endState: END }),
    assets: [k1(), asset('end-1', 'end_keyframe', { createdAt: after, driftCheck: differs('end_keyframe') })], blocked: { end_keyframe: 'Paid generation is paused.' },
  },
  'end frame: waits on the running end frame job': {
    shot: shot({ ...approvedKeyframe, endState: END }),
    assets: [k1(), asset('end-1', 'end_keyframe', { createdAt: after, driftCheck: differs('end_keyframe') })], waits: { end_keyframe: 'New end frame opens again when the running job is done.' },
  },
  'end frame: content-rejected, unchanged': {
    shot: shot({ ...approvedKeyframe, endState: END }), assets: [k1()],
    jobs: [failedJob('end_keyframe', { shot: { ...content, endState: END } as BoardShot['content'], end: { start: { assetId: 'kf-1' }, endState: END } })],
  },
  'end frame: unchecked, offered its check': { shot: shot({ ...approvedKeyframe, endState: END }), assets: [k1(), asset('end-1', 'end_keyframe', { createdAt: after })] },
  'end frame: unchecked while a check runs': { shot: shot({ ...approvedKeyframe, endState: END }), assets: [k1(), asset('end-1', 'end_keyframe', { createdAt: after })], checking: { end_keyframe: true } },
  'end frame: waits for an approved start keyframe': { shot: shot({ endState: END }), assets: [k1({ createdAt: after })] },
};

/** Content-check cases only `primaryStep` is pinned on (not rendered, so the snapshots stay as they are). */
const rejectionCases: Record<string, FrameCase> = {
  'clip: the estimate says the same request was content-rejected': { shot: shot(approvedKeyframe), assets: [k1()], blocked: { clip: `${CONTENT_REJECTION_TITLE}. Edit the shot.` } },
  'keyframe with an end position: content-rejected, unchanged': {
    shot: shot({ endState: END }), assets: [], jobs: [failedJob('keyframe', { shot: { ...content, endState: END } as BoardShot['content'] })],
  },
  'keyframe: content-rejected, unchanged, after a keyframe was approved': {
    shot: shot(approvedKeyframe), assets: [k1()], jobs: [failedJob('keyframe', { shot: content })],
  },
  'keyframe: failed, not a content rejection': {
    shot: shot(), assets: [],
    jobs: [{ ...failedJob('keyframe', {}), items: [{ shotId: 'shot-1', status: 'failed', error: { title: 'The provider timed out', cause: 'Timeout.', mayHaveBeenCharged: true } }] }],
  },
  'end frame: content-rejected, then a paused clip': {
    shot: shot({ ...approvedKeyframe, endState: END }), assets: [k1()], blocked: { clip: 'Paid generation is paused.' },
    jobs: [failedJob('end_keyframe', { shot: { ...content, endState: END } as BoardShot['content'], end: { start: { assetId: 'kf-1' }, endState: END } })],
  },
};

const viewOf = (c: FrameCase) =>
  shotViews({ shots: [c.shot], assets: c.assets, characters: [], jobs: c.jobs ?? [] } as unknown as Production)[0];
const estimateFor = (c: FrameCase) => (kind: InspectorKind) => estimateOf(kind, c.blocked?.[kind]);

async function renderCase(c: FrameCase) {
  const estimate = estimateFor(c);
  const actions: InspectorActions = {
    generate: () => undefined, estimate: async (kind) => estimate(kind), fix: () => undefined,
    estimateFix: async () => estimateOf('keyframe'), useVersion: () => undefined, dismissEndKeyframe: () => undefined,
  };
  const { container } = render(<Inspector view={viewOf(c)} index={0} total={1} provider="fal" spend={spend} bible={bible} references={[]}
    waits={{ ...noWaits, ...c.waits }} busy={false} checking={{ clip: false, end_keyframe: false, ...c.checking }} previewingApproval={false}
    storyHref="/story" onClose={() => undefined} actions={actions} />);
  // the estimates answer, then each check panel's own estimate
  await act(async () => {});
  await act(async () => {});
  return container;
}

/** What the user reads and can press: alerts, check panels, lock lines, then every control with its state. */
function seen(container: HTMLElement) {
  const text = (el: Element | null | undefined) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
  const state = (el: Element) => [
    (el as HTMLButtonElement).disabled ? 'disabled' : null,
    el.getAttribute('aria-disabled') === 'true' ? 'locked' : null,
    el.getAttribute('aria-describedby') ? `→ ${text(container.querySelector(`[id="${el.getAttribute('aria-describedby')}"]`))}` : null,
  ].filter(Boolean).join(' ');
  return {
    alerts: [...container.querySelectorAll('[role="alert"]')].map((el) => text(el.querySelector('p'))),
    checks: [...container.querySelectorAll('section.drift')].map((el) => `${el.getAttribute('aria-label')}: ${text(el.querySelector('h3'))}`),
    locks: [...container.querySelectorAll('.lock-reason')].map((el) => text(el)),
    controls: [...container.querySelectorAll('.inspector-b button, .inspector-b a.btn, .inspector-f button, .inspector-f a.btn')]
      .filter((el) => !el.closest('.history-row') && !el.closest('.seg'))
      .map((el) => `${text(el)}${state(el) ? ` [${state(el)}]` : ''}`),
  };
}

describe('the inspector steps per frame kind', () => {
  it.each(Object.keys(frameCases))('%s', async (name) => {
    expect(seen(await renderCase(frameCases[name]))).toMatchSnapshot();
  });
});

describe('frameSteps', () => {
  const steps = (name: string) => {
    const c = frameCases[name] ?? rejectionCases[name];
    const view = viewOf(c);
    const estimate = estimateFor(c);
    const waits = { ...noWaits, ...c.waits };
    const frames = frameSteps({ view, estimates: { keyframe: estimate('keyframe'), clip: estimate('clip'), end_keyframe: estimate('end_keyframe') },
      spend, provider: 'fal', waits, checking: { clip: false, end_keyframe: false, ...c.checking }, bible });
    return { ...frames, primary: primaryStep(view, frames, spend, 'fal', waits) };
  };

  it('locks each kind on its own refusal, and its redraw with it', () => {
    expect(steps('keyframe: locked by the server').keyframe).toMatchObject({ lock: 'Paid generation is paused.', redraw: { label: 'Redraw keyframe', disabled: true } });
    expect(steps('clip: locked by the server').clip).toMatchObject({ lock: 'Paid generation is paused.', redraw: { label: 'New clip', disabled: true } });
    const end = steps('end frame: locked by the server');
    expect(end.end_keyframe).toMatchObject({ lock: 'Paid generation is paused.', redraw: { label: 'Redraw end frame', disabled: true } });
    expect(end.keyframe.lock, 'an end frame refusal holds only the end frame').toBeNull();
  });

  it('sends a content-rejected request to the shot editor, per kind', () => {
    expect(steps('keyframe: content-rejected, unchanged').primary).toMatchObject({ rejected: 'keyframe', editFirst: true, ledger: true });
    expect(steps('keyframe: the estimate says the same request was content-rejected').primary).toMatchObject({ rejected: 'keyframe', editFirst: true, lines: [] });
    expect(steps('clip: content-rejected, unchanged').primary).toMatchObject({ rejected: 'clip', editFirst: true });
    expect(steps('end frame: content-rejected, unchanged').primary, 'a rejected end frame holds only the end frame')
      .toMatchObject({ rejected: 'end_keyframe', endFailed: true, editFirst: false, ledger: false });
  });

  it('names which request the content check rejected, and only a rejected one', () => {
    expect(steps('keyframe: locked by the server').primary).toMatchObject({ rejected: null, editFirst: false });
    expect(steps('keyframe: failed, not a content rejection').primary, 'a failure that is not a rejection')
      .toMatchObject({ rejected: null, editFirst: false, ledger: true });
    expect(steps('clip: locked by the server').primary, 'a lock that is not a rejection').toMatchObject({ rejected: null, editFirst: false, lines: ['Paid generation is paused.'] });
    expect(steps('clip: the estimate says the same request was content-rejected').primary, 'no failure shown: the refused next step is the clip')
      .toMatchObject({ rejected: 'clip', editFirst: true, lines: [] });
    expect(steps('keyframe: content-rejected, unchanged, after a keyframe was approved').primary, 'a rejected redraw of an approved keyframe is the keyframe, not the clip')
      .toMatchObject({ rejected: 'keyframe', editFirst: false });
    expect(steps('keyframe with an end position: content-rejected, unchanged').primary, 'a start keyframe that holds back the action is an image')
      .toMatchObject({ rejected: 'image', editFirst: true, ledger: true });
    expect(steps('end frame: content-rejected, then a paused clip').primary, 'the end frame failure does not hide the clip lock')
      .toMatchObject({ rejected: 'end_keyframe', editFirst: false, lines: ['Paid generation is paused.'] });
  });

  it('holds the clip on a stale approved end frame, and names that wait as the primary reason', () => {
    const s = steps('clip: waits for a current end frame');
    expect(s.clip.redraw).toMatchObject({ disabled: true });
    expect(s.primary.endWait).toMatch(/^The clip waits for a current end frame/);
    expect(s.primary.reason).toBe(s.primary.endWait);
  });

  it('offers a recheck of an outdated clip check, unless a check runs', () => {
    expect(steps('clip: outdated check').clip).toMatchObject({ check: { outdated: true }, recheckable: true });
    expect(steps('clip: outdated check while a check runs').clip.recheckable).toBe(false);
    expect(steps('clip: an older clip is not the checked one').clip.recheckable, 'only the approved clip, else the newest current, is checked').toBe(false);
    expect(steps('end frame: unchecked, offered its check').end_keyframe.recheckable).toBe(true);
    expect(steps('keyframe: locked by the server').keyframe.recheckable, 'a keyframe is checked only when it is made').toBe(false);
  });

  it('waits a kind on the running job of that kind', () => {
    expect(steps('keyframe: waits on the running keyframe job').keyframe).toMatchObject({ redraw: { disabled: true }, fix: { disabled: true } });
    expect(steps('end frame: waits on the running end frame job').end_keyframe).toMatchObject({ redraw: { disabled: true }, fix: { disabled: true } });
    expect(steps('end frame: waits for an approved start keyframe').end_keyframe).toMatchObject({ estimate: null, redraw: null });
  });
});
