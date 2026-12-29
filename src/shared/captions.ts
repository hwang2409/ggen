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

/** Burned-in captions faster than this are hard to read on a phone (common subtitle guidance is 15-17 characters a second). */
export const READING_CHARS_PER_SECOND_MAX = 17;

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

export function captionCoverageIssues(shotIds: readonly string[], captions: readonly CaptionLine[]): string[] {
  const byShotId = new Map(captions.map((caption) => [caption.shotId, caption]));
  const issues: string[] = [];
  if (!readableCaption(byShotId.get(shotIds[0]))) issues.push('/captions: first supplied shot requires readable hook dialogue or subtitle');
  if (!shotIds.slice(1, -1).some((id) => readableCaption(byShotId.get(id)))) issues.push('/captions: at least one interior shot requires readable story dialogue or subtitle');
  if (!readableCaption(byShotId.get(shotIds.at(-1)!))) issues.push('/captions: last supplied shot requires readable unresolved cliffhanger dialogue or subtitle');
  return issues;
}
