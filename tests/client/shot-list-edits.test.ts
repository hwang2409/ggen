import { describe, expect, it } from 'vitest';
import type { Document } from '../../src/shared';
import { shotListEdits } from '../../src/client/data/workshop';
import { sampleShotList } from '../../src/shared/schema/fixtures';

type Shots = Extract<Document, { kind: 'shot_list' }>['content']['shots'];
const key = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
/** the writer's 11 shots, keyed as approval keys them */
const writer: Shots = Array.from({ length: 11 }, (_, index) => ({ ...sampleShotList.shots[0], ordinal: index + 1, shotKey: key(index + 1), action: `action ${index + 1}`, subtitle: `line ${index + 1}` }));
const list = (id: string, version: number, shots: Shots) => ({ id, projectId: key(99), version, status: 'approved', sourceDocumentId: null, approvedAt: null, createdAt: '', updatedAt: '', kind: 'shot_list', content: { shots } }) as Document;
const placed = (shots: Shots) => shots.map((shot, index) => ({ ...shot, ordinal: index + 1 }));
const fresh = (action: string) => ({ ...sampleShotList.shots[0], action, shotKey: undefined });

const rows: Array<{ name: string; documents: Document[]; writerIds: string[]; expected: ReturnType<typeof shotListEdits> }> = [
  {
    // pass 4 NM4: insert after 05, remove 01, add after the last, change the lines of 03 and 08
    name: 'names every shot the user changed and added, by its number now, and counts the one taken out',
    documents: [list('w', 1, writer), list('u', 2, placed([
      ...writer.slice(1, 5).map((shot) => (shot.ordinal === 3 ? { ...shot, subtitle: 'You knew all along.' } : shot)),
      fresh('inserted'), ...writer.slice(5).map((shot) => (shot.ordinal === 8 ? { ...shot, subtitle: 'I never sent it.' } : shot)), fresh('added last'),
    ]))],
    writerIds: ['w'],
    expected: { version: 2, changed: [2, 8], added: [5, 12], removed: 1 },
  },
  { name: 'nothing when the newest list is the writer\'s', documents: [list('u', 1, writer), list('w', 2, writer)], writerIds: ['w'], expected: null },
  { name: 'nothing for a seeded first version with no writer job', documents: [list('s', 1, writer)], writerIds: [], expected: null },
  { name: 'nothing for a user version identical to the writer\'s (a restore)', documents: [list('w', 1, writer), list('u', 2, writer)], writerIds: ['w'], expected: null },
  {
    name: 'an unkeyed line edit is the same shot by its action, not a removal and an addition',
    documents: [list('w', 1, writer.map((shot) => ({ ...shot, shotKey: undefined }))), list('u', 2, writer.map((shot) => ({ ...shot, shotKey: undefined, ...(shot.ordinal === 4 && { subtitle: 'new line' }) })))],
    writerIds: ['w'],
    expected: { version: 2, changed: [4], added: [], removed: 0 },
  },
];

describe('the hand edits a chained rewrite would replace', () => {
  it.each(rows)('$name', ({ documents, writerIds, expected }) => {
    expect(shotListEdits(documents, writerIds)).toEqual(expected);
  });
});
