import { z } from 'zod';

export const EpisodeNumber = z.number().int().positive();
