import fs from 'node:fs';
import path from 'node:path';
import type Database from 'better-sqlite3';

const projectId = '00000000-0000-4000-8000-000000000001';
const episodeId = '00000000-0000-4000-8000-000000000002';
const subtitleId = '00000000-0000-4000-8000-000000000003';
const at = '2026-01-01T00:00:00.000Z';
const shotContent = (ordinal: number) => JSON.stringify({ ordinal, durationSeconds: 5, castSlugs: ['maya'], locationSlug: 'kitchen', framing: 'medium close-up', action: 'mock review frame', subtitle: ordinal === 1 ? 'You said you were dead.' : null, continuityNotes: 'fixture', imagePrompt: 'mock', motionPrompt: 'mock' });

/** imports one immutable, local-only review cut, but never when a user project exists */
export function importSample(db: Database.Database, assetsRoot: string): void {
  if ((db.prepare('SELECT count(*) AS count FROM projects WHERE is_sample = 0').get() as { count: number }).count > 0) return;
  if (db.prepare('SELECT 1 FROM projects WHERE is_sample = 1').get()) return;
  const dir = path.join(assetsRoot, projectId, 'episode');
  fs.mkdirSync(dir, { recursive: true });
  const source = path.join(process.cwd(), 'src/server/fixtures/sample/mock-episode.mp4');
  const target = path.join(dir, 'v1.mp4');
  fs.copyFileSync(source, target);
  fs.writeFileSync(path.join(assetsRoot, projectId, 'subtitle-v1.srt'), '1\n00:00:00,000 --> 00:00:05,000\nYou said you were dead.\n');
  db.prepare(`INSERT INTO projects (id,title,logline,genre,tropes_json,provider_mode,target_seconds,status,created_at,updated_at,is_sample)
    VALUES (?, ?, ?, ?, '[]', 'mock', 45, 'active', ?, ?, 1)`).run(projectId, 'The Last Voicemail', 'A woman receives a voicemail from the husband who faked his death.', null, at, at);
  db.prepare(`INSERT INTO characters (id,project_id,slug,name,description_json,approved_asset_id,created_at,updated_at) VALUES (?, ?, 'maya', 'Maya', '{}', NULL, ?, ?)`)
    .run('00000000-0000-4000-8000-000000000010', projectId, at, at);
  for (let ordinal = 1; ordinal <= 9; ordinal++) {
    const shotId = `00000000-0000-4000-8000-${String(ordinal + 10).padStart(12, '0')}`;
    const clipId = `00000000-0000-4000-8000-${String(ordinal + 30).padStart(12, '0')}`;
    db.prepare(`INSERT INTO shots (id,project_id,ordinal,duration_seconds,content_json,approved_keyframe_asset_id,approved_clip_asset_id,created_at,updated_at) VALUES (?, ?, ?, 5, ?, NULL, ?, ?, ?)`)
      .run(shotId, projectId, ordinal, shotContent(ordinal), clipId, at, at);
    db.prepare(`INSERT INTO assets (id,project_id,shot_id,kind,version,provider,model,local_path,mime_type,duration_seconds,cost_usd_micros,metadata_json,created_at) VALUES (?, ?, ?, 'clip', 1, 'sample', 'mock fixture', ?, 'video/mp4', 5, 0, '{}', ?)`)
      .run(clipId, projectId, shotId, path.relative(assetsRoot, target), at);
    db.prepare('UPDATE shots SET approved_clip_asset_id = ? WHERE id = ?').run(clipId, shotId);
  }
  db.prepare(`INSERT INTO assets (id,project_id,kind,version,provider,model,local_path,mime_type,duration_seconds,cost_usd_micros,metadata_json,created_at) VALUES (?, ?, 'episode', 1, 'sample', 'mock fixture', ?, 'video/mp4', 45, 0, ?, ?)`)
    .run(episodeId, projectId, path.relative(assetsRoot, target), JSON.stringify({ subtitleMode: 'required', sample: true }), at);
  db.prepare(`INSERT INTO assets (id,project_id,kind,version,provider,model,local_path,mime_type,cost_usd_micros,metadata_json,created_at) VALUES (?, ?, 'subtitle', 1, 'sample', 'mock fixture', ?, 'application/x-subrip', 0, ?, ?)`)
    .run(subtitleId, projectId, path.relative(assetsRoot, path.join(assetsRoot, projectId, 'subtitle-v1.srt')), JSON.stringify({ sample: true }), at);
}
