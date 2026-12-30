import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';

const projectId = '00000000-0000-4000-8000-000000000001';
const episodeId = '00000000-0000-4000-8000-000000000002';
const subtitleId = '00000000-0000-4000-8000-000000000003';
const bibleId = '00000000-0000-4000-8000-000000000004';
const sampleEpisodeId = '00000000-0000-4000-8000-000000000005';
const at = '2026-01-01T00:00:00.000Z';
const fixture = fileURLToPath(new URL('./fixtures/sample/mock-episode.mp4', import.meta.url));
// scripts/sample-fixture.ts renders the fixture from these: a 3 s hook, shots of at most 5 s, 45 s in all
export const sampleShotSeconds = [3, 5, 5, 5, 5, 5, 4, 4, 4, 5];
export const sampleCaptions = [
  'You said you were dead.', 'That nickname was ours.', 'The date is yesterday.', 'Who else is here?', 'The kitchen is empty.',
  'Meet me where it started.', 'The back door is locked.', 'Someone is outside.', 'It is his number.', 'Do not open the door.',
];
const shotStarts = sampleShotSeconds.map((_, index) => sampleShotSeconds.slice(0, index).reduce((sum, s) => sum + s, 0));
const srtTime = (second: number) => `00:00:${String(second).padStart(2, '0')},000`;
const shotActions = [
  'Maya listens to the voicemail in the dark.',
  'The message repeats her private nickname.',
  'Maya checks the date on the old recording.',
  'A second voice whispers from behind her.',
  'She turns and finds the kitchen empty.',
  'The voicemail reveals a location only they knew.',
  'Maya follows the sound to the locked back door.',
  'The deadbolt clicks from the other side.',
  'Her phone lights up with his number again.',
  'The handle starts to turn as the message says run.',
];
const shotContent = (ordinal: number) => JSON.stringify({
  ordinal, durationSeconds: sampleShotSeconds[ordinal - 1], castSlugs: ['maya'], locationSlug: 'kitchen', framing: 'medium close-up',
  action: shotActions[ordinal - 1], subtitle: sampleCaptions[ordinal - 1],
  continuityNotes: ordinal === 1 ? 'hook: the impossible voicemail begins' : ordinal === sampleShotSeconds.length ? 'final cliffhanger: the locked door opens' : 'fixture',
  imagePrompt: 'mock', motionPrompt: 'mock',
});

/** imports one immutable, local-only review cut, but never when a user project exists */
export function importSample(db: Database.Database, assetsRoot: string): void {
  fs.mkdirSync(assetsRoot, { recursive: true });
  const attemptRoot = fs.mkdtempSync(path.join(assetsRoot, '.sample-attempt-'));
  const staging = path.join(attemptRoot, 'staging');
  const mediaRoot = path.join(attemptRoot, 'media');
  const video = path.join(mediaRoot, 'episode', 'v1.mp4');
  const subtitles = path.join(mediaRoot, 'subtitle-v1.srt');
  try {
    fs.mkdirSync(path.join(staging, 'episode'), { recursive: true });
    fs.copyFileSync(fixture, path.join(staging, 'episode', 'v1.mp4'));
    fs.writeFileSync(path.join(staging, 'subtitle-v1.srt'), sampleCaptions.map((text, index) => `${index + 1}\n${srtTime(shotStarts[index])} --> ${srtTime(shotStarts[index] + sampleShotSeconds[index])}\n${text}\n`).join('\n'));

    db.transaction(() => {
      if ((db.prepare('SELECT count(*) AS count FROM projects WHERE is_sample = 0').get() as { count: number }).count > 0) return;
      if (db.prepare('SELECT 1 FROM projects WHERE is_sample = 1').get()) return;

      db.prepare(`INSERT INTO projects (id,title,logline,genre,tropes_json,provider_mode,target_seconds,status,created_at,updated_at,is_sample)
        VALUES (?, ?, ?, ?, '[]', 'mock', 45, 'active', ?, ?, 1)`).run(projectId, 'The Last Voicemail', 'A woman receives a voicemail from the husband who faked his death.', null, at, at);
      db.prepare(`INSERT INTO episodes (id,project_id,number,memory_digest,created_at,updated_at)
        VALUES (?, ?, 1, NULL, ?, ?)`).run(sampleEpisodeId, projectId, at, at);
      db.prepare(`INSERT INTO documents
        (id,project_id,kind,version,status,content_json,source_document_id,created_at,updated_at,approved_at)
        VALUES (?, ?, 'bible', 1, 'approved', ?, NULL, ?, ?, ?)`)
        .run(bibleId, projectId, JSON.stringify({
          premise: 'A courier receives a voicemail from a dead man warning her not to open her own door.', genre: 'Thriller', tropes: ['impossible message'],
          visualRules: { aspect: '9:16', palette: ['ink black', 'signal red'], lensLighting: ['phone glow', 'hard hallway light'] },
          characters: [{ slug: 'maya', name: 'Maya', role: 'courier', description: 'A night courier who trusts evidence over instinct.', wardrobe: 'dark delivery jacket', identityRules: ['short dark hair'] }],
          relationships: [], locations: [{ slug: 'kitchen', name: 'Kitchen', description: 'A dark apartment kitchen beside one locked door.' }],
          promises: ['Reveal who sent the voicemail.'], continuityNotes: ['The red phone stays in Maya’s right hand.'],
        }), at, at, at);
      db.prepare(`INSERT INTO characters (id,project_id,slug,name,description_json,approved_asset_id,created_at,updated_at) VALUES (?, ?, 'maya', 'Maya', '{}', NULL, ?, ?)`)
        .run('00000000-0000-4000-8000-000000000010', projectId, at, at);
      for (let ordinal = 1; ordinal <= sampleShotSeconds.length; ordinal++) {
        const shotId = `00000000-0000-4000-8000-${String(ordinal + 10).padStart(12, '0')}`;
        const clipId = `00000000-0000-4000-8000-${String(ordinal + 30).padStart(12, '0')}`;
        db.prepare(`INSERT INTO shots (id,project_id,episode_id,shot_key,ordinal,duration_seconds,content_json,approved_keyframe_asset_id,approved_clip_asset_id,created_at,updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`)
          .run(shotId, projectId, sampleEpisodeId, shotId, ordinal, sampleShotSeconds[ordinal - 1], shotContent(ordinal), clipId, at, at);
        db.prepare(`INSERT INTO assets (id,project_id,shot_id,kind,version,provider,model,local_path,mime_type,duration_seconds,cost_usd_micros,metadata_json,created_at) VALUES (?, ?, ?, 'clip', 1, 'mock', 'mock fixture', ?, 'video/mp4', ?, 0, '{}', ?)`)
          .run(clipId, projectId, shotId, path.relative(assetsRoot, video), sampleShotSeconds[ordinal - 1], at);
      }
      db.prepare(`INSERT INTO assets (id,project_id,episode_id,kind,version,provider,model,local_path,mime_type,width,height,duration_seconds,cost_usd_micros,metadata_json,created_at) VALUES (?, ?, ?, 'episode', 1, 'sample', 'mock fixture', ?, 'video/mp4', 360, 640, 45, 0, ?, ?)`)
        .run(episodeId, projectId, sampleEpisodeId, path.relative(assetsRoot, video), JSON.stringify({ subtitleMode: 'required', sample: true, audio: false, burnedInCaptions: true }), at);
      db.prepare(`INSERT INTO assets (id,project_id,episode_id,kind,version,provider,model,local_path,mime_type,cost_usd_micros,metadata_json,created_at) VALUES (?, ?, ?, 'subtitle', 1, 'sample', 'mock fixture', ?, 'application/x-subrip', 0, ?, ?)`)
        .run(subtitleId, projectId, sampleEpisodeId, path.relative(assetsRoot, subtitles), JSON.stringify({ sample: true }), at);

      fs.renameSync(staging, mediaRoot);
    }).immediate();
  } catch (error) {
    fs.rmSync(attemptRoot, { recursive: true, force: true });
    throw error;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
    if (!fs.existsSync(mediaRoot)) fs.rmSync(attemptRoot, { recursive: true, force: true });
  }
}
