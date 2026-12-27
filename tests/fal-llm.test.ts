import { beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

const { submit, status, result, config } = vi.hoisted(() => ({ submit: vi.fn(), status: vi.fn(), result: vi.fn(), config: vi.fn() }));
vi.mock('@fal-ai/client', () => ({ fal: { config, queue: { submit, status, result } } }));

import { FalLlmProvider, LlmSchemaError, LLM_COSTS } from '../src/server/providers/fal/llm.js';
import { GenerationOutputError } from '../src/server/providers/types.js';
import { PROMPT_SCHEMAS } from '../src/server/providers/fal/prompts.js';
import { Bible, Script, ShotList } from '../src/shared/schema/index.js';
import { FalKeyMissingError, resetFalClientForTests } from '../src/server/providers/fal/client.js';

const bible = { premise: 'A secret changes everything.', genre: 'thriller', tropes: ['secret'], visualRules: { aspect: '9:16' as const, palette: ['red'], lensLighting: ['close lens'] }, characters: [{ slug: 'ava', name: 'Ava', role: 'detective', description: 'sharp', wardrobe: 'black coat', identityRules: ['short hair'] }], relationships: [], locations: [{ slug: 'station', name: 'station', description: 'empty' }], promises: [], continuityNotes: [] };
const request = { kind: 'bible' as const, input: { logline: 'A secret changes everything.', targetSeconds: 45 } };

beforeEach(() => { vi.clearAllMocks(); resetFalClientForTests(); process.env.FAL_KEY = 'test'; delete process.env.FAL_AI_KEY; });

describe('fal llm provider', () => {
  it('submits the exact router policy and collects a schema-valid document', async () => {
    submit.mockResolvedValue({ request_id: 'req-1' });
    status.mockResolvedValue({ status: 'COMPLETED', logs: [] });
    result.mockResolvedValue({ requestId: 'req-1', data: { output: '```json\n' + JSON.stringify(bible) + '\n```', usage: { cost: 0.0000011 } } });
    const provider = new FalLlmProvider();
    const submitted = await provider.submit(request, { reservationId: 'reservation-1' });
    expect(submit).toHaveBeenCalledWith('openrouter/router', { input: expect.objectContaining({ model: 'openai/gpt-oss-20b', temperature: 0.5, max_tokens: 2400, reasoning: false, enable_web_search: false, enable_safety_checker: true }) });
    const collected = await provider.collect(submitted, await provider.poll(submitted));
    expect(collected.kind).toBe('bible');
    expect(collected.actualUsdMicros).toBe(2);
  });
  it('repairs through a second request and rejects trailing prose and extra keys', async () => {
    submit.mockResolvedValueOnce({ request_id: 'bad' }).mockResolvedValueOnce({ request_id: 'fixed' }); status.mockResolvedValue({ status: 'COMPLETED' });
    result.mockResolvedValueOnce({ data: { output: '{"wrong":true}', usage: { cost: 0.01 } } }).mockResolvedValueOnce({ data: { output: JSON.stringify(bible), usage: { cost: 0.01 } } });
    const provider = new FalLlmProvider(); const first = await provider.submit(request, { reservationId: 'r' });
    await expect(provider.collect(first, { state: 'completed' })).rejects.toMatchObject({ repairAllowed: true });
    const repair = { ...request, input: { ...request.input, repair: { invalidOutput: '{"wrong":true}', issues: ['/premise'] } } };
    const second = await provider.submit(repair, { reservationId: 'r2' });
    expect(submit.mock.calls[1][1].input.prompt).toContain('Invalid model output');
    await expect(provider.collect(second, { state: 'completed' })).resolves.toMatchObject({ kind: 'bible' });
    result.mockResolvedValue({ data: { output: JSON.stringify({ ...bible, extra: true }) + ' trailing', usage: { cost: 0 } } });
    const trailing = await provider.submit(request, { reservationId: 'r3' });
    await expect(provider.collect(trailing, { state: 'completed' })).rejects.toMatchObject({ name: 'LlmSchemaError' });
  });

  it('reports invalid output as repairable without retrying inside collect', async () => {
    submit.mockResolvedValue({ request_id: 'req-2' });
    status.mockResolvedValue({ status: 'COMPLETED' });
    result.mockResolvedValue({ requestId: 'req-2', data: { output: '{"wrong":true}', usage: { cost: 0.01 } } });
    const provider = new FalLlmProvider();
    const submitted = await provider.submit(request, { reservationId: 'reservation-2' });
    const error = await provider.collect(submitted, await provider.poll(submitted)).catch((value) => value);
    expect(error).toBeInstanceOf(LlmSchemaError);
    expect(error).toBeInstanceOf(GenerationOutputError);
    expect(error).toMatchObject({ actualUsdMicros: 10_000, providerRequestId: 'req-2', model: 'openai/gpt-oss-20b', repair: { invalidOutput: '{"wrong":true}', issues: expect.any(Array), repairAllowed: true } });
    expect(JSON.parse(JSON.stringify(error))).toMatchObject({ actualUsdMicros: 10_000, providerRequestId: 'req-2', model: 'openai/gpt-oss-20b', repair: { repairAllowed: true } });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(LlmSchemaError).toBeDefined();
  });

  it.each([undefined, null, '', '   ', 42])('rejects malformed fal request_id: %s', async (requestId) => {
    submit.mockResolvedValue({ request_id: requestId });
    const provider = new FalLlmProvider();
    await expect(provider.submit(request, { reservationId: 'reservation-3' })).rejects.toMatchObject({ name: 'FalEnvelopeError' });
  });
  it('rejects a missing reservation before touching fal', async () => {
    const provider = new FalLlmProvider();
    await expect(provider.submit(request, { reservationId: '' })).rejects.toThrow('active reservation');
    expect(submit).not.toHaveBeenCalled();
  });
});

const script = { title: 'last door', targetSeconds: 48, hook: { text: 'Ava finds the note.', tag: 'hook' }, beats: [{ visual: 'Ava opens the door.' }], cliffhanger: { text: 'The door opens on Ava.', tag: 'cliffhanger' } };
const shots = { shots: Array.from({ length: 12 }, (_, index) => ({ ordinal: index + 1, durationSeconds: 4, castSlugs: ['ava'], locationSlug: 'station', framing: 'close', action: 'Ava moves.', continuityNotes: 'same coat', imagePrompt: 'Ava in a station.', motionPrompt: 'Ava turns.' })) };

describe('prompt schema contract', () => {
  it('matches the zod document key tree', () => {
    const keyTree = (schema: unknown): Record<string, unknown> => {
      const value = schema as { shape?: Record<string, unknown>; _def: { shape: Record<string, unknown> | (() => Record<string, unknown>); } };
      const shape = value.shape ?? (typeof value._def.shape === 'function' ? value._def.shape() : value._def.shape);
      return Object.keys(shape).reduce((tree, key) => {
      const field = shape[key] as { _def?: { typeName?: string; type?: string; element?: unknown } };
      if (field._def?.typeName === 'ZodObject' || field._def?.type === 'object') return { ...tree, [key]: keyTree(shape[key]) };
      if ((field._def?.typeName === 'ZodArray' || field._def?.type === 'array') && (field._def.element as { _def?: { type?: string; typeName?: string } } | undefined)?._def?.type === 'object') return { ...tree, [key]: keyTree(field._def.element) };
      return { ...tree, [key]: true };
      }, {});
    };
    for (const [kind, schema] of Object.entries({ bible: Bible, script: Script, shotList: ShotList })) {
      const promptSchema = PROMPT_SCHEMAS[kind as keyof typeof PROMPT_SCHEMAS];
      expect(promptSchema).toEqual(z.toJSONSchema(schema));
      expect(Object.keys(promptSchema.properties ?? {})).toEqual(Object.keys(keyTree(schema)));
    }
    expect(PROMPT_SCHEMAS.script.properties?.targetSeconds).toMatchObject({ type: 'integer', minimum: 12, maximum: 60 });
    const shotProperties = PROMPT_SCHEMAS.shotList.properties?.shots as { items?: { properties?: Record<string, unknown> } };
    expect(shotProperties.items?.properties?.durationSeconds).toMatchObject({ type: 'integer', minimum: 2, maximum: 5 });
  });
});

describe('fal llm behavior table', () => {
  it.each([null, -1, Number.NaN, Infinity])('rejects invalid usage.cost %s before parsing', async (cost) => {
    submit.mockResolvedValue({ request_id: `cost-${String(cost)}` }); status.mockResolvedValue({ status: 'COMPLETED' });
    result.mockResolvedValue({ data: { output: JSON.stringify(bible), usage: { cost } } });
    const provider = new FalLlmProvider(); const submitted = await provider.submit(request, { reservationId: 'r' });
    await expect(provider.collect(submitted, await provider.poll(submitted))).rejects.toMatchObject({ name: 'FalUsageCostError' });
  });

  it('rejects partial and error envelopes as non-repairable typed failures', async () => {
    submit.mockResolvedValue({ request_id: 'envelope' }); status.mockResolvedValue({ status: 'COMPLETED' });
    for (const data of [{ partial: true, usage: { cost: 0 } }, { error: 'bad', usage: { cost: 0 } }, { output: JSON.stringify(bible) }]) {
      result.mockResolvedValue({ data }); const provider = new FalLlmProvider(); const submitted = await provider.submit(request, { reservationId: 'r' });
      await expect(provider.collect(submitted, await provider.poll(submitted))).rejects.toMatchObject({ name: data.output ? 'FalUsageCostError' : 'FalEnvelopeError' });
    }
  });

  it('rejects a script with the wrong target seconds only', async () => {
    submit.mockResolvedValue({ request_id: 'script-target' }); status.mockResolvedValue({ status: 'COMPLETED' });
    result.mockResolvedValue({ data: { output: JSON.stringify({ ...script, targetSeconds: 45 }), usage: { cost: 0 } } });
    const provider = new FalLlmProvider(); const submitted = await provider.submit({ kind: 'script', input: { bible, targetSeconds: 48 } }, { reservationId: 'r' });
    await expect(provider.collect(submitted, { state: 'completed' })).rejects.toMatchObject({ issues: ['/targetSeconds: must equal requested targetSeconds'] });
  });

  const shotFailure = async (output: object, issue: string) => {
    submit.mockResolvedValue({ request_id: issue }); status.mockResolvedValue({ status: 'COMPLETED' });
    result.mockResolvedValue({ data: { output: JSON.stringify(output), usage: { cost: 0 } } });
    const provider = new FalLlmProvider(); const submitted = await provider.submit({ kind: 'shotList', input: { bible, script, targetSeconds: 48 } }, { reservationId: 'r' });
    await expect(provider.collect(submitted, { state: 'completed' })).rejects.toMatchObject({ name: 'LlmSchemaError', issues: [issue] });
  };
  it('rejects only a wrong duration sum', () => shotFailure({ ...shots, shots: shots.shots.map((shot, i) => i === 0 ? { ...shot, durationSeconds: 3 } : shot) }, '/shots/durationSeconds: total must equal requested targetSeconds'));
  it('rejects only an unknown cast slug', () => shotFailure({ ...shots, shots: shots.shots.map((shot, i) => i === 0 ? { ...shot, castSlugs: ['missing'] } : shot) }, '/shots/castSlugs: unknown character slug'));
  it('rejects only an unknown location slug', () => shotFailure({ ...shots, shots: shots.shots.map((shot, i) => i === 0 ? { ...shot, locationSlug: 'missing' } : shot) }, '/shots/locationSlug: unknown location slug'));
  it('rejects only a noncontiguous ordinal', () => shotFailure({ ...shots, shots: shots.shots.map((shot, i) => i === 0 ? { ...shot, ordinal: 2 } : shot) }, '/shots/ordinal: must be contiguous'));

  it('uses token estimates with a ten-thousand-micro floor and marks repairs', () => {
    const provider = new FalLlmProvider();
    expect(provider.estimate(request)).toMatchObject({ usdMicros: 10_000, repair: false });
    expect(provider.estimate({ kind: 'shotList', input: { bible, script, targetSeconds: 48 } })).toMatchObject({ usdMicros: 10_000, repair: false });
    expect(provider.estimate({ ...request, input: { ...request.input, repair: { invalidOutput: '{}', issues: ['bad'] } } })).toMatchObject({ usdMicros: LLM_COSTS.repair, repair: true });
  });

  it('maps FAL_AI_KEY and rejects a missing key', async () => {
    delete process.env.FAL_KEY; process.env.FAL_AI_KEY = 'mapped-secret'; submit.mockResolvedValue({ request_id: 'mapped' });
    const provider = new FalLlmProvider(); await provider.submit(request, { reservationId: 'r' });
    expect(config).toHaveBeenCalledWith({ credentials: 'mapped-secret' });
    resetFalClientForTests(); delete process.env.FAL_KEY; delete process.env.FAL_AI_KEY;
    await expect(provider.submit(request, { reservationId: 'r' })).rejects.toBeInstanceOf(FalKeyMissingError);
  });

  it('never fetches the network', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    submit.mockResolvedValue({ request_id: 'network-guard' }); status.mockResolvedValue({ status: 'COMPLETED' }); result.mockResolvedValue({ data: { output: JSON.stringify(bible), usage: { cost: 0 } } });
    const provider = new FalLlmProvider(); const submitted = await provider.submit(request, { reservationId: 'r' }); await provider.collect(submitted, await provider.poll(submitted));
    expect(fetchSpy).not.toHaveBeenCalled(); fetchSpy.mockRestore();
  });

  it('persists repair state across provider instances', async () => {
    submit.mockResolvedValue({ request_id: 'repair' }); status.mockResolvedValue({ status: 'COMPLETED' }); result.mockResolvedValue({ data: { output: '{"bad":true}', usage: { cost: 0.01 } } });
    const repairRequest = { ...request, input: { ...request.input, repair: { invalidOutput: '{}', issues: ['/premise'] } } };
    const first = new FalLlmProvider(); const persisted = await first.submit(repairRequest, { reservationId: 'r' });
    await expect(new FalLlmProvider().collect(persisted, { state: 'completed' })).rejects.toMatchObject({ name: 'LlmSchemaError', repairAllowed: false });
  });
});
