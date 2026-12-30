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

/** The field whose text is burned in for a shot: its subtitle when it has text, else its dialogue. */
export function captionField(value: unknown): 'subtitle' | 'dialogue' | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const content = value as Record<string, unknown>;
  return (['subtitle', 'dialogue'] as const).find((field) => typeof content[field] === 'string' && (content[field] as string).trim());
}

/** The line the viewer reads on screen for a shot or caption row. */
export function readableCaption(value: unknown): string | undefined {
  const field = captionField(value);
  return field && (value as Record<string, string>)[field].trim();
}

// shortcut: a label is one to three capitalized words before a colon ("Vale:", "Celeste Vance:"); it does not know the cast,
// so a capitalized lead-in such as "Tonight: ..." also drops. upgrade to the bible's names if that shows up in real lines.
const SPEAKER = /^\p{Lu}[\p{L}’'.-]*(?: \p{Lu}[\p{L}’'.-]*){0,2}:\s+(?=\S)/u;

/** What is burned into the picture: the readable line without a speaker label ("Vale: You look pale." reads "You look pale."). The editor keeps the label. */
export function onScreenCaption(value: unknown): string | undefined {
  return readableCaption(value)?.replace(SPEAKER, '');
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

/** A line as the viewer reads it, for comparing: no speaker label, case, or closing punctuation. */
const bare = (text: string) => text.replace(SPEAKER, '').trim().toLowerCase().replace(/[\s.!?…]+$/u, '');

/**
 * The script's hook when the script says it as a line (a beat's dialogue or caption), else null: a writer's hook such as
 * "Elena confronts the groom." describes the scene, and no shot is expected to repeat it.
 */
export function scriptHookLine(script: { hook: { text: string }; beats: ReadonlyArray<{ dialogue?: string; caption?: string }> } | null | undefined): string | null {
  const hook = script?.hook.text.trim();
  if (!hook) return null;
  return script!.beats.some((beat) => [beat.dialogue, beat.caption].some((line) => line !== undefined && bare(line) === bare(hook))) ? hook : null;
}

/** The hook must land within this many seconds of the start. */
export const HOOK_SECONDS = 3;

/** Every shot proven to start before second 3 is on screen in the hook window; an unknown duration (at index `unknown`) hides the rest. */
export function hookWindow<T extends { durationSeconds?: unknown }>(shots: readonly T[]): { onScreen: T[]; unknown?: number } {
  const onScreen: T[] = [];
  let start = 0;
  for (const [i, shot] of shots.entries()) {
    if (start >= HOOK_SECONDS) break;
    onScreen.push(shot);
    const seconds = Number(shot.durationSeconds);
    if (!(Number.isFinite(seconds) && seconds > 0)) return { onScreen, unknown: i };
    start += seconds;
  }
  return { onScreen };
}

/** The hook line when none of the opening shots (those on screen in the first 3 s) says it any more, else null. */
export function hookLineOffScreen(hookLine: string | null, opening: readonly unknown[]): string | null {
  if (!hookLine) return null;
  const says = (shot: unknown) => (['dialogue', 'subtitle'] as const).some((field) => {
    const line = (shot as Record<string, unknown> | null)?.[field];
    return typeof line === 'string' && bare(line) === bare(hookLine);
  });
  return opening.some(says) ? null : hookLine;
}
