import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type Database from 'better-sqlite3';
import { AssetKind, Id, type Asset } from '../../shared/schema';
import { createAssetRepository, type AssetInsert } from '../db/repositories';

const allowed = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/svg+xml', 'video/mp4', 'text/plain', 'application/x-subrip']);
const extension = (mime:string) => ({
  'image/png':'png', 'image/jpeg':'jpg', 'image/webp':'webp', 'image/svg+xml':'svg',
  'video/mp4':'mp4', 'text/plain':'srt', 'application/x-subrip':'srt',
}[mime]);
export type PutAssetMetadata = Omit<AssetInsert, 'kind'> & { kind: Asset['kind'] };

function validateIdentity(meta:PutAssetMetadata) {
  AssetKind.parse(meta.kind);
  Id.parse(meta.projectId);
  if (meta.characterId) Id.parse(meta.characterId);
  if (meta.shotId) Id.parse(meta.shotId);
  if (meta.kind === 'character_ref' && (!meta.characterId || meta.shotId)) throw new Error('character_ref requires only characterId');
  if ((meta.kind === 'keyframe' || meta.kind === 'clip') && (!meta.shotId || meta.characterId)) throw new Error(`${meta.kind} requires only shotId`);
  if ((meta.kind === 'episode' || meta.kind === 'subtitle') && (meta.characterId || meta.shotId)) throw new Error(`${meta.kind} is project-scoped`);
}

export function createAssetStorage(db:Database.Database, root=process.env.GGEN_ASSETS_ROOT ?? 'assets', maxSize=100*1024*1024) {
  const repository=createAssetRepository(db);
  fs.mkdirSync(root,{recursive:true});
  const realRoot=fs.realpathSync(root);

  const put=async(input:Buffer|NodeJS.ReadableStream, meta:PutAssetMetadata) => {
    if (!allowed.has(meta.mime)) throw new Error('unsupported mime type');
    validateIdentity(meta);
    const id=randomUUID();
    const directory=path.join(realRoot,meta.projectId,meta.kind,id);
    await fsp.mkdir(directory,{recursive:true});
    const temp=path.join(directory,`.upload-${randomUUID()}.tmp`);
    let published:string|undefined;
    try {
      let size=0;
      const limit=new Transform({
        transform(chunk:Buffer, _encoding, callback) {
          size+=chunk.length;
          callback(size > maxSize ? new Error('asset too large') : null, chunk);
        },
      });
      await pipeline(input instanceof Buffer ? Readable.from(input) : Readable.from(input), limit, fs.createWriteStream(temp,{flags:'wx'}));
      const handle=await fsp.open(temp,'r');
      try { await handle.sync(); } finally { await handle.close(); }
      return repository.insertNext(meta,id,(version) => {
        const final=path.join(directory,`v${version}.${extension(meta.mime)}`);
        fs.renameSync(temp,final);
        published=final;
        return path.relative(realRoot,final);
      });
    } catch (error) {
      await fsp.rm(temp,{force:true});
      if (published) await fsp.rm(published,{force:true});
      throw error;
    }
  };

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
    open:(id:string) => fs.createReadStream(pathForTrustedAsset(id)),
    pathForTrustedAsset,
    get:repository.get,
  };
}
