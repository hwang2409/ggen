import type { MediaProfile } from '../types.js';

const kleinParams = {
  image_size: { width: 720, height: 1280 }, num_images: 1, output_format: 'png',
  enable_prompt_expansion: false, enable_safety_checker: true, sync_mode: false,
};
const seedreamParams = {
  image_size: { width: 1440, height: 2560 }, num_images: 1, max_images: 1, enable_safety_checker: true,
};

// List prices: Flux Klein 1K $0.009/image; Seedream 4.5 $0.04/image;
// Wan 2.7 720p $0.10/second; H3 Max Turbo 768P $0.04/requested second (fal bills the
// requested duration, not the up-to-0.7 s it may run over).
export const falMediaProfiles = {
  photoreal: {
    characterReference: { endpoint: 'blackforestlabs/flux-3/klein/text-to-image', params: kleinParams, usdMicros: 9_000 },
    keyframe: { endpoint: 'blackforestlabs/flux-3/klein/edit-image', params: kleinParams, usdMicros: 9_000 },
    clip: {
      endpoint: 'fal-ai/wan/v2.7/image-to-video',
      params: (duration: number) => ({
        negative_prompt: 'identity drift, face distortion, extra limbs, new people, new objects, wardrobe change, object transformation, camera shake, fast motion, cut, transition, text, subtitles, logo',
        resolution: '720p', duration, enable_prompt_expansion: false, enable_safety_checker: true,
      }),
      billing: (seconds: number) => ({ unit: 'second', units: seconds, usdMicros: 100_000 * seconds }),
    },
  },
  anime: {
    characterReference: { endpoint: 'fal-ai/bytedance/seedream/v4.5/text-to-image', params: seedreamParams, usdMicros: 40_000 },
    keyframe: { endpoint: 'fal-ai/bytedance/seedream/v4.5/edit', params: seedreamParams, usdMicros: 40_000 },
    clip: {
      endpoint: 'minimax/h3-max-turbo/image-to-video',
      params: (duration: number) => ({
        duration, resolution: '768P', generate_audio: false, prompt_expansion_mode: 'disabled', enable_safety_checker: true,
      }),
      billing: (seconds: number) => ({ unit: 'second', units: seconds, usdMicros: 40_000 * seconds }),
    },
  },
} as const;

export function falMediaProfile(profile: MediaProfile | undefined) {
  return falMediaProfiles[profile ?? 'photoreal'];
}
