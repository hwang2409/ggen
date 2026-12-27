import type { Asset, Character, Document, DocumentKind, ProjectSummary, Shot } from './schema';

export type ItemState = 'approved' | 'pending review' | 'stale';
export type ProgressItem = { state: ItemState; approved: boolean; pendingReview: boolean; stale: boolean };

export function documentProgress(documents: Document[], kind: DocumentKind): ProgressItem {
  const versions = documents.filter((document) => document.kind === kind);
  const approved = versions.some((document) => document.status === 'approved');
  const latest = versions.reduce<Document | undefined>((current, document) => (!current || document.version > current.version ? document : current), undefined);
  const stale = latest?.status === 'stale' || false;
  const pendingReview = !stale && latest?.status === 'draft' || false;
  return { state: stale ? 'stale' : pendingReview ? 'pending review' : 'approved', approved: approved && !stale, pendingReview, stale };
}

export function assetProgress(assets: Asset[], approvedAssetId: string | null, sourceStale = false): ProgressItem {
  const approved = approvedAssetId !== null;
  const latest = assets.reduce<Asset | undefined>((current, asset) => (!current || asset.version > current.version ? asset : current), undefined);
  const stale = sourceStale || latest?.staleAt !== null && latest !== undefined;
  const pendingReview = !stale && latest !== undefined && latest.id !== approvedAssetId;
  return { state: stale ? 'stale' : pendingReview ? 'pending review' : 'approved', approved, pendingReview, stale };
}

export type StageCounts = Pick<ProjectSummary, 'episodeReady' | 'shots' | 'clipsApproved' | 'keyframesApproved'> & { bibleApproved: boolean; scriptApproved: boolean; shotListApproved: boolean; characters: number; charactersApproved: number; documents: number };

export function stageFromCounts(row: StageCounts): Pick<ProjectSummary, 'stage' | 'stageLabel'> {
  const storyReady = row.bibleApproved && row.scriptApproved && row.shotListApproved;
  const castReady = storyReady && row.characters === row.charactersApproved;
  let stage: ProjectSummary['stage'] = 'story';
  if (row.episodeReady || (row.shots > 0 && row.clipsApproved === row.shots)) stage = 'review';
  else if (row.shots > 0 || castReady) stage = 'board';
  else if (row.bibleApproved) stage = 'cast';
  let stageLabel = 'no draft yet';
  if (row.episodeReady) stageLabel = 'episode assembled';
  else if (row.clipsApproved > 0) stageLabel = `${row.clipsApproved}/${row.shots} clips`;
  else if (row.shots > 0) stageLabel = `${row.keyframesApproved}/${row.shots} keyframes`;
  else if (row.shotListApproved) stageLabel = 'shot list approved';
  else if (row.scriptApproved) stageLabel = 'script approved';
  else if (row.bibleApproved) stageLabel = 'bible approved';
  else if (row.documents > 0) stageLabel = 'bible draft';
  return { stage, stageLabel };
}

export type StageInput = {
  documents: Document[];
  characters: Character[];
  shots: Shot[];
  assets: Asset[];
  episodeReady?: boolean;
};

export function projectProgress(input: StageInput): Pick<ProjectSummary, 'stage' | 'stageLabel' | 'needsReview' | 'stale' | 'shots' | 'keyframesApproved' | 'clipsApproved' | 'episodeReady'> {
  const bible = documentProgress(input.documents, 'bible');
  const script = documentProgress(input.documents, 'script');
  const shotList = documentProgress(input.documents, 'shot_list');
  const characterItems = input.characters.map((character) => assetProgress(input.assets.filter((asset) => asset.characterId === character.id && asset.kind === 'character_ref'), character.approvedAssetId, character.staleAt !== null));
  const shotItems = input.shots.map((shot) => ({
    keyframe: assetProgress(input.assets.filter((asset) => asset.shotId === shot.id && asset.kind === 'keyframe'), shot.approvedKeyframeAssetId, shot.staleAt !== null),
    clip: assetProgress(input.assets.filter((asset) => asset.shotId === shot.id && asset.kind === 'clip'), shot.approvedClipAssetId, shot.staleAt !== null),
  }));
  const storyReady = bible.approved && script.approved && shotList.approved;
  const castReady = storyReady && characterItems.every((item) => item.approved);
  const episodeReady = input.episodeReady ?? input.assets.some((asset) => asset.kind === 'episode');
  const clipsApproved = shotItems.filter((item) => item.clip.approved).length;
  const keyframesApproved = shotItems.filter((item) => item.keyframe.approved).length;
  let stage: ProjectSummary['stage'] = 'story';
  if (episodeReady || (input.shots.length > 0 && clipsApproved === input.shots.length)) stage = 'review';
  else if (input.shots.length > 0 || castReady) stage = 'board';
  else if (bible.approved) stage = 'cast';
  let stageLabel = 'no draft yet';
  if (episodeReady) stageLabel = 'episode assembled';
  else if (clipsApproved > 0) stageLabel = `${clipsApproved}/${input.shots.length} clips`;
  else if (input.shots.length > 0) stageLabel = `${keyframesApproved}/${input.shots.length} keyframes`;
  else if (shotList.approved) stageLabel = 'shot list approved';
  else if (script.approved) stageLabel = 'script approved';
  else if (bible.approved) stageLabel = 'bible approved';
  else if (input.documents.length > 0) stageLabel = 'bible draft';
  const all = [bible, script, shotList, ...characterItems, ...shotItems.flatMap((item) => [item.keyframe, item.clip])];
  return { stage, stageLabel, needsReview: all.filter((item) => item.pendingReview).length, stale: all.filter((item) => item.stale).length, shots: input.shots.length, keyframesApproved, clipsApproved, episodeReady };
}
