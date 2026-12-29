// Mock document templates for the fake /api server (tests/support/fakeApi.ts). They mirror src/server/providers/mock
// closely enough that the screens' validation passes, so a fake job writes a version the client can approve.
import type { BibleInput, Project, ScriptInput, ShotListInput } from '../../src/shared';

export function mockBible(project: Project): BibleInput {
  const lead = project.logline.match(/\b[A-Z][a-z]+\b/g)?.find((w) => !['A', 'An', 'The'].includes(w)) ?? 'Iris';
  return {
    premise: project.logline,
    genre: project.genre ?? 'romantic suspense',
    tropes: project.tropes.length ? project.tropes : ['secret promise', 'one last chance'],
    visualRules: { aspect: '9:16', palette: ['midnight blue', 'warm amber', 'soft rose'], lensLighting: ['50 mm close-ups', 'neon edge light'] },
    characters: [
      { slug: 'lead', name: lead, role: 'lead', description: `${lead} carries the unanswered part of the premise.`, wardrobe: 'deep blue jacket, amber scarf', identityRules: ['Short dark hair', 'Steady gaze', 'Amber scarf, always visible'] },
      { slug: 'rival', name: 'Theo Vale', role: 'the one holding the truth', description: 'Theo knows what the lead has been avoiding.', wardrobe: 'cream coat, rose pin', identityRules: ['Cream coat', 'Rose pin on the left lapel', 'Calm, unreadable'] },
    ],
    props: [],
    relationships: [`${lead} and Theo share a promise neither will name.`],
    locations: [
      { slug: 'primary', name: 'Rooftop diner', description: 'Compact, after midnight, one neon sign' },
      { slug: 'threshold', name: 'Blue-lit doorway', description: 'Narrow, where choices become public' },
    ],
    promises: ['The secret surfaces before sunrise', 'One choice changes them'],
    continuityNotes: ['Keep the amber scarf and rose pin visible when they face each other.'],
  };
}

export function mockScript(bible: BibleInput, targetSeconds: number): ScriptInput {
  const lead = bible.characters[0]?.name ?? 'The lead';
  const rival = bible.characters[1]?.name ?? 'The rival';
  return {
    title: `${lead}’s last night`,
    targetSeconds,
    hook: { text: `${lead} finds ${rival}’s promise written on the wrong door.`, tag: 'hook' },
    beats: [
      { visual: `A phone glows in ${lead}’s hand: come alone.`, caption: 'come alone.' },
      { visual: `${lead} crosses the ${bible.locations[0]?.name.toLowerCase() ?? 'street'} while the city holds its breath.`, dialogue: `${lead}: You said you would never come back.` },
      { visual: `${rival} steps from the blue light, one hand hidden.`, dialogue: `${rival}: I came back for the part you stole.` },
      { visual: 'The scarf catches on the door as it closes.', caption: 'the truth is on the other side.' },
      { visual: `A second message arrives, sent from ${lead}’s own number.`, dialogue: `${lead}: Then who sent the first one?` },
    ],
    cliffhanger: { text: `The door opens on ${lead}’s own face.`, tag: 'cliffhanger' },
  };
}

export function mockShotList(bible: BibleInput, script: ScriptInput): ShotListInput {
  const count = Math.min(12, Math.max(6, Math.round(script.targetSeconds / 4)));
  const base = Math.min(5, Math.max(2, Math.floor(script.targetSeconds / count)));
  const framings = ['CU', 'wide', 'over-shoulder'];
  const rows = [{ visual: script.hook.text } as ScriptInput['beats'][number], ...script.beats, { visual: script.cliffhanger.text }];
  return {
    shots: Array.from({ length: count }, (_, index) => {
      const beat = rows[Math.min(rows.length - 1, Math.floor((index * rows.length) / count))];
      return {
        ordinal: index + 1,
        durationSeconds: base,
        castSlugs: index % 3 === 0 ? [bible.characters[0].slug] : bible.characters.slice(0, 2).map((c) => c.slug),
        locationSlug: bible.locations[index > count / 2 ? bible.locations.length - 1 : 0].slug,
        framing: framings[index % 3],
        action: beat.visual,
        dialogue: beat.dialogue,
        subtitle: beat.caption ?? beat.dialogue?.split(': ').slice(1).join(': '),
        continuityNotes: bible.continuityNotes[0] ?? 'Match the previous eyeline.',
        imagePrompt: `vertical microdrama frame, ${bible.visualRules.palette.join(', ')}, ${beat.visual}`,
        motionPrompt: 'subtle push-in, restrained movement, preserve identity',
        propSlugs: [],
      };
    }),
  };
}

