import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type Database from 'better-sqlite3';

const projectId = '00000000-0000-4000-8000-000000000001';
const episodeId = '00000000-0000-4000-8000-000000000002';
const subtitleId = '00000000-0000-4000-8000-000000000003';
const bibleId = '00000000-0000-4000-8000-000000000004';
const at = '2026-01-01T00:00:00.000Z';
const fixture = fileURLToPath(new URL('./fixtures/sample/mock-episode.mp4', import.meta.url));
const captions = [
  'You said you were dead.', 'That nickname was ours.', 'The date is yesterday.', 'Who else is here?',
  'The kitchen is empty.', 'Meet me where it started.', 'The back door is locked.', 'Someone is outside.', 'Do not open the door.',
];
const shotActions = [
  'Maya listens to the voicemail in the dark.',
  'The message repeats her private nickname.',
  'Maya checks the date on the old recording.',
  'A second voice whispers from behind her.',
  'She turns and finds the kitchen empty.',
  'The voicemail reveals a location only they knew.',
  'Maya follows the sound to the locked back door.',
  'The deadbolt clicks from the other side.',
  'The handle starts to turn as the message says run.',
];
const shotContent = (ordinal: number) => JSON.stringify({
  ordinal, durationSeconds: 5, castSlugs: ['maya'], locationSlug: 'kitchen', framing: 'medium close-up',
  action: shotActions[ordinal - 1], subtitle: captions[ordinal - 1],
  continuityNotes: ordinal === 1 ? 'hook: the impossible voicemail begins' : ordinal === 9 ? 'final cliffhanger: the locked door opens' : 'fixture',
  imagePrompt: 'mock', motionPrompt: 'mock',
});

/** imports one immutable, local-only review cut, but never when a user project exists */
export function importSample(db: Database.Database, assetsRoot: string): void {
  fs.mkdirSync(assetsRoot, { recursive: true });
  const projectRoot = path.join(assetsRoot, projectId);
  const staging = fs.mkdtempSync(path.join(assetsRoot, '.sample-import-'));
  let promoted = false;
  const stagedVideo = path.join(staging, 'v1.mp4');
  const stagedSubtitles = path.join(staging, 'subtitle-v1.srt');
  const video = path.join(projectRoot, 'episode', 'v1.mp4');
  const subtitles = path.join(projectRoot, 'subtitle-v1.srt');
  fs.copyFileSync(fixture, stagedVideo);
  fs.writeFileSync(stagedSubtitles, captions.map((text, index) => `${index + 1}\n00:00:${String(index * 5).padStart(2, '0')},000 --> 00:00:${String((index + 1) * 5).padStart(2, '0')},000\n${text}\n`).join('\n'));

  try {
    db.transaction(() => {
      if ((db.prepare('SELECT count(*) AS count FROM projects WHERE is_sample = 0').get() as { count: number }).count > 0) return;
      if (db.prepare('SELECT 1 FROM projects WHERE is_sample = 1').get()) return;

      db.prepare(`INSERT INTO projects (id,title,logline,genre,tropes_json,provider_mode,target_seconds,status,created_at,updated_at,is_sample)
        VALUES (?, ?, ?, ?, '[]', 'mock', 45, 'active', ?, ?, 1)`).run(projectId, 'The Last Voicemail', 'A woman receives a voicemail from the husband who faked his death.', null, at, at);
      db.prepare(`INSERT INTO documents
        (id,project_id,kind,version,status,content_json,source_document_id,created_at,updated_at)
        VALUES (?, ?, 'bible', 1, 'approved', ?, NULL, ?, ?)`)
        .run(bibleId, projectId, JSON.stringify({
          premise: 'A courier receives a voicemail from a dead man warning her not to open her own door.', genre: 'Thriller', tropes: ['impossible message'],
          visualRules: { aspect: '9:16', palette: ['ink black', 'signal red'], lensLighting: ['phone glow', 'hard hallway light'] },
          characters: [{ slug: 'maya', name: 'Maya', role: 'courier', description: 'A night courier who trusts evidence over instinct.', wardrobe: 'dark delivery jacket', identityRules: ['short dark hair'] }],
          relationships: [], locations: [{ slug: 'kitchen', name: 'Kitchen', description: 'A dark apartment kitchen beside one locked door.' }],
          promises: ['Reveal who sent the voicemail.'], continuityNotes: ['The red phone stays in Maya’s right hand.'],
        }), at, at);
      db.prepare(`INSERT INTO characters (id,project_id,slug,name,description_json,approved_asset_id,created_at,updated_at) VALUES (?, ?, 'maya', 'Maya', '{}', NULL, ?, ?)`)
        .run('00000000-0000-4000-8000-000000000010', projectId, at, at);
      for (let ordinal = 1; ordinal <= 9; ordinal++) {
        const shotId = `00000000-0000-4000-8000-${String(ordinal + 10).padStart(12, '0')}`;
        const clipId = `00000000-0000-4000-8000-${String(ordinal + 30).padStart(12, '0')}`;
        db.prepare(`INSERT INTO shots (id,project_id,ordinal,duration_seconds,content_json,approved_keyframe_asset_id,approved_clip_asset_id,created_at,updated_at) VALUES (?, ?, ?, 5, ?, NULL, ?, ?, ?)`)
          .run(shotId, projectId, ordinal, shotContent(ordinal), clipId, at, at);
        db.prepare(`INSERT INTO assets (id,project_id,shot_id,kind,version,provider,model,local_path,mime_type,duration_seconds,cost_usd_micros,metadata_json,created_at) VALUES (?, ?, ?, 'clip', 1, 'sample', 'mock fixture', ?, 'video/mp4', 5, 0, '{}', ?)`)
          .run(clipId, projectId, shotId, path.relative(assetsRoot, video), at);
      }
      db.prepare(`INSERT INTO assets (id,project_id,kind,version,provider,model,local_path,mime_type,duration_seconds,cost_usd_micros,metadata_json,created_at) VALUES (?, ?, 'episode', 1, 'sample', 'mock fixture', ?, 'video/mp4', 45, 0, ?, ?)`)
        .run(episodeId, projectId, path.relative(assetsRoot, video), JSON.stringify({ subtitleMode: 'required', sample: true, audio: false, burnedInCaptions: true }), at);
      db.prepare(`INSERT INTO assets (id,project_id,kind,version,provider,model,local_path,mime_type,cost_usd_micros,metadata_json,created_at) VALUES (?, ?, 'subtitle', 1, 'sample', 'mock fixture', ?, 'application/x-subrip', 0, ?, ?)`)
        .run(subtitleId, projectId, path.relative(assetsRoot, subtitles), JSON.stringify({ sample: true }), at);

      fs.mkdirSync(path.dirname(video), { recursive: true });
      fs.renameSync(stagedVideo, video);
      fs.renameSync(stagedSubtitles, subtitles);
      promoted = true;
    }).immediate();
  } catch (error) {
    if (promoted) fs.rmSync(projectRoot, { recursive: true, force: true });
    throw error;
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}
