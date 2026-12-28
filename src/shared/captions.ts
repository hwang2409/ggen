import { z } from 'zod';

export const SubtitleMode = z.enum(['required', 'none']);
export type SubtitleMode = z.infer<typeof SubtitleMode>;

export const CaptionLine = z.object({
  shotId: z.string().min(1),
  dialogue: z.string().trim().min(1).optional(),
  subtitle: z.string().trim().min(1).optional(),
}).strict();
export type CaptionLine = z.infer<typeof CaptionLine>;

export const CaptionOutput = z.object({ captions: z.array(CaptionLine) }).strict();
export type CaptionOutput = z.infer<typeof CaptionOutput>;

export function readableCaption(value: unknown): string | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const content = value as Record<string, unknown>;
  for (const candidate of [content.subtitle, content.dialogue]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

export function hasReadableCaption(values: readonly unknown[]): boolean {
  return values.some((value) => readableCaption(value) !== undefined);
}
