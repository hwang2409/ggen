import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const spies = vi.hoisted(() => ({
  falConstructor: vi.fn(),
  falConfig: vi.fn(),
  falSubmit: vi.fn(),
}));

vi.mock('../src/server/providers/fal/index.js', () => ({
  FalProvider: class {
    constructor() { spies.falConstructor(); }
  },
}));
vi.mock('@fal-ai/client', () => ({
  fal: { config: spies.falConfig, queue: { submit: spies.falSubmit } },
}));

import { migrate, openDatabase } from '../src/server/db/index.js';
import { createDocumentRepository, createProjectRepository } from '../src/server/db/repositories/index.js';
import { createDefaultWorker, createGenerationRuntime } from '../src/server/index.js';
import { createAssetStorage } from '../src/server/assets/storage.js';
import { enqueuePipelinePlan, planPipelineAction } from '../src/server/pipeline/orchestrator.js';
import { getJob } from '../src/server/jobs/index.js';

const roots: string[] = [];
const originalFalAiKey = process.env.FAL_AI_KEY;
const originalFalKey = process.env.FAL_KEY;

afterEach(async () => {
  vi.clearAllMocks();
  if (originalFalAiKey === undefined) delete process.env.FAL_AI_KEY; else process.env.FAL_AI_KEY = originalFalAiKey;
  if (originalFalKey === undefined) delete process.env.FAL_KEY; else process.env.FAL_KEY = originalFalKey;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function setup(providerMode: 'mock' | 'fal') {
  delete process.env.FAL_AI_KEY;
  delete process.env.FAL_KEY;
  const root = await mkdtemp(path.join(os.tmpdir(), 'ggen-provider-mode-'));
  roots.push(root);
  const db = openDatabase(path.join(root, 'db.sqlite'));
  migrate(db);
  const project = createProjectRepository(db).create({ logline: 'A secret changes everything.', providerMode, targetSeconds: 12 });
  const runtime = createGenerationRuntime(createAssetStorage(db, path.join(root, 'assets')));
  return { db, project, runtime, worker: createDefaultWorker(db, runtime) };
}

describe('project provider mode', () => {
  it('completes a mock action without constructing fal or touching its client', async () => {
    const { db, project, runtime, worker } = await setup('mock');
    try {
      const plan = planPipelineAction(db, { storage: runtime.storage, providers: runtime.providers }, project.id, 'bible', undefined)!;
      const job = enqueuePipelinePlan(db, project.id, 'bible', plan, 'default');
      expect(await worker.runOnce()).toBe(true);
      expect(getJob(db, job.id)).toMatchObject({ status: 'complete' });
      expect(createDocumentRepository(db).list(project.id, project.latestEpisode.id, 'bible')).toHaveLength(1);
      expect(spies.falConstructor).not.toHaveBeenCalled();
      expect(spies.falConfig).not.toHaveBeenCalled();
      expect(spies.falSubmit).not.toHaveBeenCalled();
    } finally { db.close(); }
  });

  it('fails fal mode without a key before reservation with an actionable error', async () => {
    const { db, project, runtime } = await setup('fal');
    try {
      expect(() => planPipelineAction(db, { storage: runtime.storage, providers: runtime.providers }, project.id, 'bible', undefined))
        .toThrow('fal is unavailable: set FAL_AI_KEY in .env');
      expect(db.prepare('SELECT count(*) AS count FROM jobs').get()).toEqual({ count: 0 });
      expect(db.prepare('SELECT count(*) AS count FROM spend_entries').get()).toEqual({ count: 0 });
      expect(spies.falConstructor).not.toHaveBeenCalled();
      expect(spies.falConfig).not.toHaveBeenCalled();
      expect(spies.falSubmit).not.toHaveBeenCalled();
    } finally { db.close(); }
  });
});
