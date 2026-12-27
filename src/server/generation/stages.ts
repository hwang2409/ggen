import { createAssetStorage } from '../assets/storage.js';
import type { GenerationProvider } from '../providers/types.js';

export type ProviderAdapter = GenerationProvider | (() => GenerationProvider);
export type ProviderRegistry = Partial<Record<'mock' | 'fal', ProviderAdapter>>;

export type GenerationRuntime = {
  storage: ReturnType<typeof createAssetStorage>;
  providers: { mock: ProviderAdapter; fal?: ProviderAdapter };
};
