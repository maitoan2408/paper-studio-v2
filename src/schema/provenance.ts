import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { fail, parseWith, readJsonFile } from '../core/errors.ts';
import { sha256Hex } from '../core/hash.ts';
import { Id, Sha256 } from './common.ts';
import type { ArtPack } from './art-pack.ts';
import type { Film } from './film.ts';
import type { SceneFrame } from '../scene/sample.ts';

const policy = z.object({
  requiredPacks: z.array(Id),
  assets: z.object({
    allowed: z.record(z.string(), z.object({requires: z.array(z.enum(['sourceUrl','attribution','verified','licenseFile']))})),
    pending: z.array(z.string()), forbidden: z.array(z.string()),
  }),
}).parse(JSON.parse(readFileSync(new URL('../../config/licenses.json', import.meta.url), 'utf8')));
const field = z.string().trim().min(1).nullable();
const Entry = z.object({
  assetId: Id, assetSha256: Sha256, source: z.enum(['external','original']).nullable(),
  creator: field, license: field, reviewStatus: z.enum(['pending','blocked','verified']),
  sourceUrl: z.httpUrl().nullable(), sourceCommit: field, originalSha256: Sha256.nullable(),
  modifications: field, attribution: field, licenseFile: field,
}).strict();
const missing = 'PROVENANCE_FIELD_MISSING';

export function validateEntries(pack: ArtPack, raw: unknown) {
  const rows = parseWith(z.array(Entry), raw, missing, pack.id);
  const seen = new Map<string, z.output<typeof Entry>>();
  const rules = policy.assets;
  for (const e of rows) {
    const path = pack.id + '/' + e.assetId;
    const a = pack.assets.get(e.assetId);
    if (!a) fail('PROVENANCE_UNKNOWN_ASSET', path, 'remove entry or add asset to manifest');
    if (seen.has(e.assetId)) fail('PROVENANCE_DUPLICATE', path, 'keep one entry per asset');
    seen.set(e.assetId, e);
    if (a.sha256 !== e.assetSha256) fail('PROVENANCE_SHA_MISMATCH', path, 'review changed asset and update hash');
    // Unknown legacy origin is represented explicitly and can never pass release.
    if (e.source === null && e.reviewStatus !== 'verified' && !e.creator && !e.license) continue;
    if (!e.source || !e.creator || !e.license) fail(missing, path, 'supply source, creator and license');
    if (e.source === 'external' && !e.sourceUrl) fail(missing, path, 'external asset needs sourceUrl');
    if (rules.pending.includes(e.license)) fail('ART_LICENSE_PENDING_POLICY', path, e.license);
    if (rules.forbidden.includes(e.license) || !Object.hasOwn(rules.allowed,e.license))
      fail('ART_LICENSE_FORBIDDEN', path, e.license);
    for (const key of rules.allowed[e.license]!.requires) {
      if (key === 'verified' ? e.reviewStatus !== 'verified' || e.source !== 'original' : !e[key])
        fail(missing, path, 'license requires ' + key);
    }
  }
  for (const id of pack.assets.keys()) if (!seen.has(id)) fail('PROVENANCE_MISSING', pack.id, 'add entry for ' + id);
  return seen;
}

export function provenance(pack: ArtPack) {
  const file = join(pack.dir, 'provenance.json');
  if (!existsSync(file)) {
    if (policy.requiredPacks.includes(pack.id)) fail('PROVENANCE_FILE_MISSING', file, 'add per-asset provenance');
    return null;
  }
  const doc = parseWith(z.object({schemaVersion:z.literal(1),pack:z.literal(pack.id),entries:z.array(z.unknown())}).strict(),
    readJsonFile(file), missing, file);
  return { entries: validateEntries(pack, doc.entries), sha256: sha256Hex(readFileSync(file)) };
}

export function credits(film: Film, frames: readonly SceneFrame[], release = false) {
  const used = new Set(frames.flatMap(f => f.sprites.map(s => s.asset)));
  const provenanceSha256: Record<string,string|null> = {};
  const assets = [];
  for (const packId of [...film.packs.keys()].sort()) {
    const pack = film.packs.get(packId)!;
    const info = provenance(pack);
    provenanceSha256[packId] = info?.sha256 ?? null;
    for (const assetId of [...pack.assets.keys()].sort()) {
      if (!used.has(assetId)) continue;
      const row = info?.entries.get(assetId);
      if (release && row?.reviewStatus !== 'verified') fail('RELEASE_BLOCKED', packId + '/' + assetId, 'verify rights before release');
      assets.push({packId, ...row ?? {assetId,assetSha256:pack.assets.get(assetId)!.sha256,reviewStatus:'pending'}});
    }
  }
  return {provenanceSha256, assets};
}
