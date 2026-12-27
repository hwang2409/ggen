import { beforeEach, describe, expect, it, vi } from 'vitest';

const { submit, status, result, config } = vi.hoisted(() => ({ submit: vi.fn(), status: vi.fn(), result: vi.fn(), config: vi.fn() }));
vi.mock('@fal-ai/client', () => ({ fal: { config, queue: { submit, status, result } } }));

import { FalProvider, LlmSchemaError } from '../src/server/providers/fal/llm.js';
import { resetFalClientForTests } from '../src/server/providers/fal/client.js';

const bible = { premise: 'A secret changes everything.', genre: 'thriller', tropes: ['secret'], visualRules: { aspect: '9:16' as const, palette: ['red'], lensLighting: ['close lens'] }, characters: [{ slug: 'ava', name: 'Ava', role: 'detective', description: 'sharp', wardrobe: 'black coat', identityRules: ['short hair'] }], relationships: [], locations: [{ slug: 'station', name: 'station', description: 'empty' }], promises: [], continuityNotes: [] };
const request = { kind: 'bible' as const, input: { logline: 'A secret changes everything.', targetSeconds: 45 } };

describe('fal llm provider', () => {
  beforeEach(() => { vi.clearAllMocks(); resetFalClientForTests(); process.env.FAL_KEY = 'test'; delete process.env.FAL_AI_KEY; });
  it('submits the exact router policy and collects a schema-valid document', async () => {
    submit.mockResolvedValue({ request_id: 'req-1' });
    status.mockResolvedValue({ status: 'COMPLETED', logs: [] });
    result.mockResolvedValue({ requestId: 'req-1', data: { output: '```json\n' + JSON.stringify(bible) + '\n```', usage: { cost: 0.0000011 } } });
    const provider = new FalProvider();
    const submitted = await provider.submit(request, { reservationId: 'reservation-1' });
    expect(submit).toHaveBeenCalledWith('openrouter/router', { input: expect.objectContaining({ model: 'openai/gpt-oss-20b', temperature: 0.5, max_tokens: 2400, reasoning: false, enable_web_search: false }) });
    const collected = await provider.collect(submitted, await provider.poll(submitted));
    expect(collected.kind).toBe('bible');
    expect(collected.actualUsdMicros).toBe(2);
  });
  it('reports invalid output as repairable without retrying inside collect', async () => {
    submit.mockResolvedValue({ request_id: 'req-2' });
    status.mockResolvedValue({ status: 'COMPLETED' });
    result.mockResolvedValue({ requestId: 'req-2', data: { output: '{"wrong":true}', usage: { cost: 0.01 } } });
    const provider = new FalProvider();
    const submitted = await provider.submit(request, { reservationId: 'reservation-2' });
    await expect(provider.collect(submitted, await provider.poll(submitted))).rejects.toMatchObject({ name: 'LlmSchemaError', repairAllowed: true });
    expect(submit).toHaveBeenCalledTimes(1);
    expect(LlmSchemaError).toBeDefined();
  });
  it('rejects a missing reservation before touching fal', async () => {
    const provider = new FalProvider();
    await expect(provider.submit(request, { reservationId: '' })).rejects.toThrow('active reservation');
    expect(submit).not.toHaveBeenCalled();
  });
});
