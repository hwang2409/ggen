import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type Database from 'better-sqlite3';
import { AssetKind, Id, type Asset } from '../../shared/schema';
import { createAssetRepository, type AssetInsert } from '../db/repositories';
import { finalizeAssetSourceCurrency } from '../pipeline/staleness';

const allowed = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml', 'video/mp4', 'text/plain', 'application/x-subrip']);
const extension = (mime:string) => ({
  'image/png':'png', 'image/jpeg':'jpg', 'image/webp':'webp', 'image/svg+xml':'svg',
  'video/mp4':'mp4', 'text/plain':'srt', 'application/x-subrip':'srt',
}[mime]);
export type PutAssetMetadata = Omit<AssetInsert, 'kind'> & { kind: Asset['kind'] };

function validateIdentity(db: Database.Database, meta:PutAssetMetadata) {
  AssetKind.parse(meta.kind);
  Id.parse(meta.projectId);
  if (meta.characterId) Id.parse(meta.characterId);
  if (meta.shotId) Id.parse(meta.shotId);
  if (meta.episodeId) Id.parse(meta.episodeId);
  if (meta.kind === 'character_ref' && (!meta.characterId || meta.shotId || meta.episodeId)) throw new Error('character_ref requires only characterId');
  if ((meta.kind === 'keyframe' || meta.kind === 'end_keyframe' || meta.kind === 'clip') && (!meta.shotId || meta.characterId || meta.episodeId)) throw new Error(`${meta.kind} requires only shotId`);
  if ((meta.kind === 'episode' || meta.kind === 'subtitle') && (!meta.episodeId || meta.characterId || meta.shotId)) throw new Error(`${meta.kind} requires only episodeId`);
  if (meta.episodeId && !db.prepare('SELECT 1 FROM episodes WHERE project_id = ? AND id = ?').get(meta.projectId, meta.episodeId)) {
    throw new Error('episodeId does not belong to this project');
  }
}

export function createAssetStorage(db:Database.Database, root=process.env.GGEN_ASSETS_ROOT ?? 'assets', maxSize=100*1024*1024) {
  const repository=createAssetRepository(db);
  fs.mkdirSync(root,{recursive:true});
  const realRoot=fs.realpathSync(root);

  const putGroup=async(
    items:Array<{ input:Buffer|NodeJS.ReadableStream; meta:PutAssetMetadata }>,
    options: { finalize?: (assets: Asset[]) => void } = {},
  ) => {
    const pairAssetId=randomUUID();
    const staged:Array<{ id:string; meta:PutAssetMetadata; temp:string; directory:string; published?:string }> = [];
    try {
      for (const item of items) {
        if (!allowed.has(item.meta.mime)) throw new Error('unsupported mime type');
        validateIdentity(db, item.meta);
        const id=randomUUID();
        const directory=path.join(realRoot,item.meta.projectId,item.meta.kind,id);
        await fsp.mkdir(directory,{recursive:true});
        const temp=path.join(directory,`.upload-${randomUUID()}.tmp`);
        const stagedItem = { id, meta: item.meta, temp, directory };
        staged.push(stagedItem);
        let size=0;
        const limit=new Transform({
          transform(chunk:Buffer, _encoding, callback) {
            size+=chunk.length;
            callback(size > maxSize ? new Error('asset too large') : null, chunk);
          },
        });
        await pipeline(item.input instanceof Buffer ? Readable.from(item.input) : Readable.from(item.input), limit, fs.createWriteStream(temp,{flags:'wx'}));
        const handle=await fsp.open(temp,'r');
        try { await handle.sync(); } finally { await handle.close(); }
        stagedItem.meta = { ...item.meta, metadata: { ...(item.meta.metadata as Record<string, unknown> ?? {}), pairAssetId } };
      }
      return repository.insertGroup(staged.map((item) => ({
        input: item.meta,
        id: item.id,
        publish: (version:number) => {
          const final=path.join(item.directory,`v${version}.${extension(item.meta.mime)}`);
          fs.renameSync(item.temp,final);
          item.published=final;
          return path.relative(realRoot,final);
        },
      })), (assets) => {
        for (const asset of assets) finalizeAssetSourceCurrency(db, asset.id);
        options.finalize?.(assets);
      });
    } catch (error) {
      await Promise.all(staged.flatMap((item) => [fsp.rm(item.temp,{force:true}), item.published ? fsp.rm(item.published,{force:true}) : Promise.resolve()]));
      throw error;
    }
  };
  const put=async(
    input:Buffer|NodeJS.ReadableStream,
    meta:PutAssetMetadata,
    options: { finalize?: (assets: Asset[]) => void } = {},
  ) => (await putGroup([{ input, meta }], options))[0];

  const pathForTrustedAsset=(id:string) => {
    Id.parse(decodeURIComponent(id));
    const asset=repository.row(id);
    if (!asset) throw new Error('asset not found');
    const candidate=path.resolve(realRoot,asset.local_path);
    if (candidate === realRoot || !candidate.startsWith(`${realRoot}${path.sep}`)) throw new Error('asset path escapes root');
    const relative=path.relative(realRoot,candidate);
    let current=realRoot;
    for (const part of relative.split(path.sep)) {
      current=path.join(current,part);
      if (fs.lstatSync(current).isSymbolicLink()) throw new Error('asset path contains symlink');
    }
    const realCandidate=fs.realpathSync(candidate);
    if (!realCandidate.startsWith(`${realRoot}${path.sep}`)) throw new Error('asset path escapes root');
    return realCandidate;
  };

  return {
    put,
    putGroup,
    open:(id:string) => fs.createReadStream(pathForTrustedAsset(id)),
    pathForTrustedAsset,
    get:repository.get,
  };
}
