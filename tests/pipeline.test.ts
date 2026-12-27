import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sampleBible } from '../src/shared/schema/fixtures';
import { createAssetStorage } from '../src/server/assets/storage';
import { migrate, openDatabase } from '../src/server/db';
import { createAssetRepository, createDocumentRepository, createProjectRepository } from '../src/server/db/repositories';
import { JobRegistry, JobWorker, getJob, registerAssemblyHandler, runGeneration } from '../src/server/jobs';
import { activeReservationsForJob, assertActiveReservation, getSpendSummary } from '../src/server/spend';
import { enqueuePipelineAction, registerPipelineHandler } from '../src/server/pipeline/orchestrator';
import { approveCharacterAsset, approveShotAsset, setDocumentStatus } from '../src/server/pipeline/staleness';
import { MockProvider } from '../src/server/providers/mock';
import type { GenerationProvider, GenerationRequest, SubmittedGeneration } from '../src/server/providers/types';
import { LlmSchemaError } from '../src/server/providers/fal/llm';
import { createApp } from '../src/server';

const roots: string[] = [];
const databases: Array<ReturnType<typeof openDatabase>> = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  for (const db of databases.splice(0)) db.close();
  await Promise.all(roots.splice(0).map((root) => fsp.rm(root, { recursive: true, force: true })));
});

function setup(providerMode: 'mock' | 'fal' = 'mock', provider?: GenerationProvider) {
  const root = path.join(os.tmpdir(), `pipeline-${crypto.randomUUID()}`);
  roots.push(root);
  const db = openDatabase(path.join(root, 'db.sqlite'));
  databases.push(db);
  migrate(db);
  const project = createProjectRepository(db).create({ logline: 'A detective meets her double at midnight.', providerMode, targetSeconds: 12 });
  const storage = createAssetStorage(db, path.join(root, 'assets'));
  const mock = new MockProvider();
  const registry = new JobRegistry();
  registerPipelineHandler(registry, { providers: { mock, fal: provider ?? mock }, storage });
  registerAssemblyHandler(registry, path.join(root, 'assets'));
  const worker = new JobWorker(db, registry);
  return { db, project, storage, worker, root };
}

async function run(worker: JobWorker, db: ReturnType<typeof openDatabase>, jobId: string) {
  expect(await worker.runOnce()).toBe(true);
  const job = getJob(db, jobId)!;
  expect(job.status, JSON.stringify(job.error)).toBe('complete');
  return job;
}

function approveLatestDocument(db: ReturnType<typeof openDatabase>, projectId: string, kind: 'bible' | 'script' | 'shot_list') {
  const document = createDocumentRepository(db).list(projectId, kind).at(-1)!;
  setDocumentStatus(db, document.id, 'approved');
  return document;
}

async function prepareThroughShots(context: ReturnType<typeof setup>) {
  for (const [action, kind] of [['bible', 'bible'], ['script', 'script'], ['shot-list', 'shot_list']] as const) {
    const job = enqueuePipelineAction(context.db, context.project.id, action);
    await run(context.worker, context.db, job.id);
    approveLatestDocument(context.db, context.project.id, kind);
  }
}

async function approveGeneratedAssets(context: ReturnType<typeof setup>, action: 'character-references' | 'keyframes' | 'clips') {
  const job = enqueuePipelineAction(context.db, context.project.id, action);
  await run(context.worker, context.db, job.id);
  const assets = createAssetRepository(context.db).list(context.project.id, action === 'character-references' ? 'character_ref' : action === 'keyframes' ? 'keyframe' : 'clip');
  for (const asset of assets) {
    if (action === 'character-references') approveCharacterAsset(context.db, asset.characterId!, asset.id);
    else approveShotAsset(context.db, asset.shotId!, asset.id, action === 'keyframes' ? 'keyframe' : 'clip');
  }
  return { job, assets };
}

describe('microdrama pipeline', () => {
  it('runs the complete mock flow through real ffmpeg assembly without network', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('network is forbidden in pipeline tests'); }));
    const context = setup();
    await prepareThroughShots(context);
    await approveGeneratedAssets(context, 'character-references');
    await approveGeneratedAssets(context, 'keyframes');
    await approveGeneratedAssets(context, 'clips');
    const assembly = enqueuePipelineAction(context.db, context.project.id, 'assembly');
    expect(assembly.type).toBe('assemble');
    await run(context.worker, context.db, assembly.id);
    const assets = createAssetRepository(context.db).list(context.project.id);
    expect(assets.filter(({ kind }) => kind === 'episode')).toHaveLength(1);
    expect(assets.filter(({ kind }) => kind === 'subtitle')).toHaveLength(1);
    expect(globalThis.fetch).not.toHaveBeenCalled();
  }, 30_000);

  it('deduplicates overlapping actions before reservation, submission, and publication', async () => {
    const context = setup();
    const submit = vi.fn(async (request: GenerationRequest, options: { reservationId: string }) => ({
      provider: 'mock' as const, requestId: 'one-request', kind: request.kind, reservationId: options.reservationId, request,
    }));
    const provider: GenerationProvider = {
      name: 'mock',
      estimate: (request) => ({ usdMicros: 10, model: 'dedupe-test', operation: request.kind, repair: false }),
      submit,
      poll: async () => ({ state: 'completed' }),
      collect: async (submitted) => ({ kind: 'bible', content: sampleBible, actualUsdMicros: 8, model: 'dedupe-test', providerRequestId: submitted.requestId }),
    };
    const registry = new JobRegistry();
    registerPipelineHandler(registry, { providers: { mock: provider, fal: provider }, storage: context.storage });

    const first = enqueuePipelineAction(context.db, context.project.id, 'bible');
    const second = enqueuePipelineAction(context.db, context.project.id, 'bible');
    expect(second.id).toBe(first.id);
    await run(new JobWorker(context.db, registry), context.db, first.id);

    expect(submit).toHaveBeenCalledOnce();
    expect(context.db.prepare('SELECT count(*) AS count FROM generation_attempts WHERE job_id = ?').get(first.id)).toEqual({ count: 1 });
    expect(createDocumentRepository(context.db).list(context.project.id, 'bible')).toHaveLength(1);
  });

  it('does not publish a second document when recovery starts after atomic publication', async () => {
    const context = setup();
    const job = enqueuePipelineAction(context.db, context.project.id, 'bible');
    await run(context.worker, context.db, job.id);
    expect(createDocumentRepository(context.db).list(context.project.id, 'bible')).toHaveLength(1);
    context.db.prepare("UPDATE jobs SET status = 'recovering', phase = 'recovering' WHERE id = ?").run(job.id);
    await run(context.worker, context.db, job.id);
    expect(createDocumentRepository(context.db).list(context.project.id, 'bible')).toHaveLength(1);
  });

  it('enforces approval gates before a job can reserve or submit', async () => {
    const context = setup();
    expect(() => enqueuePipelineAction(context.db, context.project.id, 'script')).toThrow('bible must be approved');
    expect(() => enqueuePipelineAction(context.db, context.project.id, 'character-references')).toThrow('bible must be approved');
    expect(context.db.prepare('SELECT count(*) AS count FROM jobs').get()).toEqual({ count: 0 });
    expect(context.db.prepare('SELECT count(*) AS count FROM spend_entries').get()).toEqual({ count: 0 });
  });

  it('snapshots project provider mode and rejects a browser provider override', async () => {
    const context = setup('mock');
    const first = enqueuePipelineAction(context.db, context.project.id, 'bible');
    createProjectRepository(context.db).update(context.project.id, { providerMode: 'fal' });
    const overlapping = enqueuePipelineAction(context.db, context.project.id, 'bible');
    context.db.prepare("UPDATE jobs SET status = 'failed', phase = 'failed' WHERE id = ?").run(first.id);
    const second = enqueuePipelineAction(context.db, context.project.id, 'bible');
    expect(overlapping.id).toBe(first.id);
    expect(first.provider).toBe('mock');
    expect(second.provider).toBe('fal');
    const app = createApp({ db: context.db, assetsRoot: path.join(context.root, 'route-assets') }).listen(0);
    try {
      const address = app.address();
      if (!address || typeof address === 'string') throw new Error('server did not start');
      const response = await fetch(`http://127.0.0.1:${address.port}/api/projects/${context.project.id}/actions/bible`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ provider: 'mock' }),
      });
      expect(response.status).toBe(400);
    } finally { await new Promise<void>((resolve) => app.close(() => resolve())); }
  });

  it('continues a partial batch and a retry reserves and submits only the missing item', async () => {
    const context = setup();
    await prepareThroughShots(context);
    const local = new MockProvider();
    let failedOnce = false;
    const submittedSlugs: string[] = [];
    const flaky: GenerationProvider = {
      name: 'mock',
      estimate: (request) => local.estimate(request),
      async submit(request, options) {
        assertActiveReservation(context.db, options.reservationId);
        if (request.kind === 'characterReference') submittedSlugs.push(request.input.character.slug);
        if (request.kind === 'characterReference' && !failedOnce) {
          failedOnce = true;
          throw new Error('forced first-item failure');
        }
        return local.submit(request, options);
      },
      poll: (submitted) => local.poll(submitted),
      collect: (submitted, status) => local.collect(submitted, status),
    };
    const registry = new JobRegistry();
    registerPipelineHandler(registry, { providers: { mock: flaky, fal: flaky }, storage: context.storage });
    const worker = new JobWorker(context.db, registry);
    const first = enqueuePipelineAction(context.db, context.project.id, 'character-references');
    expect(first.progressTotal).toBe(2);
    await worker.runOnce();
    const successfulAssets = createAssetRepository(context.db).list(context.project.id, 'character_ref');
    expect(successfulAssets).toHaveLength(1);
    expect(submittedSlugs).toHaveLength(2);

    const retry = enqueuePipelineAction(context.db, context.project.id, 'character-references');
    expect(retry.progressTotal).toBe(1);
    expect(retry.input).toEqual({ action: 'character-references' });
    await run(worker, context.db, retry.id);
    expect(submittedSlugs).toHaveLength(3);
    expect(createAssetRepository(context.db).list(context.project.id, 'character_ref')).toHaveLength(2);
    expect(context.db.prepare('SELECT count(*) AS count FROM generation_attempts WHERE job_id = ?').get(retry.id)).toEqual({ count: 1 });
  }, 20_000);

  it('resumes a persisted provider request after process restart without submitting again', async () => {
    const context = setup();
    const firstSubmit = vi.fn(async (request: GenerationRequest, options: { reservationId: string }) => ({
      provider: 'mock' as const, requestId: 'persisted-request-1', kind: request.kind, reservationId: options.reservationId, request,
    }));
    const firstProvider: GenerationProvider = {
      name: 'mock',
      estimate: (request) => ({ usdMicros: 10, model: 'restart-test', operation: request.kind, repair: false }),
      submit: firstSubmit,
      poll: async () => { throw new Error('simulated process stop after submit'); },
      collect: async () => { throw new Error('first process must not collect'); },
    };
    const firstRegistry = new JobRegistry();
    registerPipelineHandler(firstRegistry, { providers: { mock: firstProvider, fal: firstProvider }, storage: context.storage });
    const job = enqueuePipelineAction(context.db, context.project.id, 'bible');
    await new JobWorker(context.db, firstRegistry).runOnce();
    expect(firstSubmit).toHaveBeenCalledOnce();
    const persisted = context.db.prepare('SELECT provider_request_id, submitted_json FROM generation_attempts WHERE job_id = ?').get(job.id) as { provider_request_id: string; submitted_json: string };
    expect(persisted.provider_request_id).toBe('persisted-request-1');
    expect(JSON.parse(persisted.submitted_json)).toMatchObject({ requestId: 'persisted-request-1', request: { kind: 'bible' } });

    context.db.prepare("UPDATE jobs SET status = 'recovering', phase = 'recovering', next_attempt_at = NULL WHERE id = ?").run(job.id);
    const secondSubmit = vi.fn(async () => { throw new Error('recovery must not submit'); });
    const recoveredSubmissions: SubmittedGeneration[] = [];
    const secondProvider: GenerationProvider = {
      name: 'mock',
      estimate: (request) => ({ usdMicros: 10, model: 'restart-test', operation: request.kind, repair: false }),
      submit: secondSubmit,
      poll: async (submitted) => { recoveredSubmissions.push(submitted); return { state: 'completed' }; },
      collect: async (submitted) => ({ kind: 'bible', content: sampleBible, actualUsdMicros: 8, model: 'restart-test', providerRequestId: submitted.requestId }),
    };
    const secondRegistry = new JobRegistry();
    const recoveredStorage = createAssetStorage(context.db, path.join(context.root, 'assets'));
    registerPipelineHandler(secondRegistry, { providers: { mock: secondProvider, fal: secondProvider }, storage: recoveredStorage });
    await run(new JobWorker(context.db, secondRegistry), context.db, job.id);
    expect(secondSubmit).not.toHaveBeenCalled();
    expect(recoveredSubmissions).toHaveLength(1);
    expect(recoveredSubmissions[0]).toMatchObject({ requestId: 'persisted-request-1', request: { kind: 'bible' } });
    expect(createDocumentRepository(context.db).list(context.project.id, 'bible')).toHaveLength(1);
  });

  it('settles charged invalid output once and reserves the repair separately', async () => {
    const context = setup();
    createProjectRepository(context.db).update(context.project.id, { providerMode: 'fal' });
    const submittedRequests: GenerationRequest[] = [];
    const reservationIds: string[] = [];
    const job = enqueuePipelineAction(context.db, context.project.id, 'bible');
    const initialRequest: GenerationRequest = { kind: 'bible', input: { logline: context.project.logline, targetSeconds: context.project.targetSeconds } };
    const firstProvider: GenerationProvider = {
      name: 'fal',
      estimate: (request) => ({ usdMicros: 10_000, model: 'repair-test', operation: request.kind, repair: false }),
      async submit(request, options) {
        assertActiveReservation(context.db, options.reservationId);
        submittedRequests.push(request);
        reservationIds.push(options.reservationId);
        return { provider: 'fal', requestId: 'charged-invalid-1', kind: request.kind, reservationId: options.reservationId, request };
      },
      async poll() { return { state: 'completed' }; },
      async collect(submitted) {
        throw new LlmSchemaError({ invalidOutput: '{"premise":null}', issues: ['premise is required'], repairAllowed: true }, {
          actualUsdMicros: 7_000, providerRequestId: submitted.requestId, model: 'repair-test',
        });
      },
    };
    await expect(runGeneration(context.db, job.id, firstProvider, initialRequest, {
      itemKey: 'document:bible:initial',
      onDurableTransitionForTest: (state) => { if (state === 'settled') throw new Error('simulated process stop after output settlement'); },
    })).rejects.toThrow('simulated process stop after output settlement');

    const repairProvider: GenerationProvider = {
      name: 'fal',
      estimate: (request) => ({ usdMicros: 10_000, model: 'repair-test', operation: request.kind, repair: 'repair' in request.input && Boolean(request.input.repair) }),
      async submit(request, options) {
        assertActiveReservation(context.db, options.reservationId);
        submittedRequests.push(request);
        reservationIds.push(options.reservationId);
        return { provider: 'fal', requestId: 'repair-2', kind: request.kind, reservationId: options.reservationId, request };
      },
      async poll() { return { state: 'completed' }; },
      async collect(submitted) {
        return { kind: 'bible', content: sampleBible, actualUsdMicros: 9_000, model: 'repair-test', providerRequestId: submitted.requestId };
      },
    };
    const registry = new JobRegistry();
    registerPipelineHandler(registry, { providers: { mock: new MockProvider(), fal: repairProvider }, storage: context.storage });
    await run(new JobWorker(context.db, registry), context.db, job.id);

    expect(submittedRequests).toHaveLength(2);
    expect(submittedRequests[0]).not.toHaveProperty('input.repair');
    expect(submittedRequests[1]).toMatchObject({ input: { repair: { invalidOutput: '{"premise":null}', issues: ['premise is required'] } } });
    expect(new Set(reservationIds).size).toBe(2);
    expect(activeReservationsForJob(context.db, job.id)).toHaveLength(0);
    const settled = getSpendSummary(context.db).lineItems.filter((entry) => entry.state === 'settled');
    expect(settled.filter((entry) => entry.providerRequestId === 'charged-invalid-1')).toHaveLength(1);
    expect(settled.find((entry) => entry.providerRequestId === 'charged-invalid-1')?.actualUsdMicros).toBe(7_000);
    expect(settled.find((entry) => entry.providerRequestId === 'repair-2')?.actualUsdMicros).toBe(9_000);
    expect(getSpendSummary(context.db)).toMatchObject({ settledUsdMicros: 16_000, reservedUsdMicros: 0 });
  });

  it('registers collected fal provenance only after an active reservation', async () => {
    const context = setup('fal');
    await prepareThroughShots({ ...context, project: { ...context.project, providerMode: 'mock' } });
    // The setup actions were queued from the persisted fal mode, so switch before creating a focused fal provider job.
    createProjectRepository(context.db).update(context.project.id, { providerMode: 'mock' });
    const references = await approveGeneratedAssets(context, 'character-references');
    expect(references.assets.length).toBeGreaterThan(0);
    createProjectRepository(context.db).update(context.project.id, { providerMode: 'fal' });

    let submitted: { request: GenerationRequest; reservationId: string } | undefined;
    const falProvider: GenerationProvider = {
      name: 'fal',
      estimate(request) { return { usdMicros: 10_000, model: 'fal-test-keyframe', operation: request.kind, repair: false }; },
      async submit(request, options) {
        assertActiveReservation(context.db, options.reservationId);
        submitted = { request, reservationId: options.reservationId };
        return { provider: 'fal', requestId: 'fal-provenance-1', kind: request.kind, reservationId: options.reservationId, request };
      },
      async poll() { return { state: 'completed' }; },
      async collect(value: SubmittedGeneration) {
        if (value.request.kind !== 'keyframe') throw new Error('expected keyframe');
        const mock = new MockProvider();
        const local = await mock.submit(value.request, { reservationId: 'local' });
        const generated = await mock.collect(local, { state: 'completed' });
        if (generated.kind !== 'keyframe') throw new Error('expected keyframe result');
        return { ...generated, actualUsdMicros: 10_000, model: 'fal-test-keyframe', providerRequestId: value.requestId, sourceUrl: 'https://output.invalid/keyframe.png', seed: 123 };
      },
    };
    const registry = new JobRegistry();
    registerPipelineHandler(registry, { providers: { mock: new MockProvider(), fal: falProvider }, storage: context.storage });
    const worker = new JobWorker(context.db, registry);
    const shotId = (context.db.prepare('SELECT id FROM shots ORDER BY ordinal LIMIT 1').get() as { id: string }).id;
    const job = enqueuePipelineAction(context.db, context.project.id, 'keyframes', [shotId]);
    await run(worker, context.db, job.id);
    expect(submitted).toBeDefined();
    const row = createAssetRepository(context.db).list(context.project.id, 'keyframe').at(-1)!;
    const metadata = row.metadata as Record<string, unknown>;
    expect(row).toMatchObject({ provider: 'fal', prompt: expect.any(String), seed: 123, model: 'fal-test-keyframe', sourceUrl: 'https://output.invalid/keyframe.png', costUsdMicros: 10_000 });
    expect(metadata).toMatchObject({ jobId: job.id, itemKey: `shot:${shotId}:keyframe`, providerRequestId: 'fal-provenance-1' });
    expect(metadata.referenceAssetIds).toEqual(expect.any(Array));
  }, 20_000);
});
