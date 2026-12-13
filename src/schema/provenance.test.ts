import test from 'node:test';
import assert from 'node:assert/strict';
import { loadArtPack } from './art-pack.ts';
import { credits, provenance, validateEntries } from './provenance.ts';
import { loadFilm } from './film.ts';
import { sampleAll } from '../render/render.ts';

const pack = loadArtPack('assets/xuong-giay');
const entries = [...pack.assets.values()].map(a => ({
  assetId: a.id, assetSha256: a.sha256, source: 'external', license: 'CC0-1.0', creator: 'Fixture',
  sourceUrl: 'https://example.org/art', reviewStatus: 'pending', attribution: null, originalSha256: null,
  licenseFile: null, modifications: null, sourceCommit: null,
}));
for (const [code, change] of [
  ['PROVENANCE_MISSING', { omit: true }],
  ['PROVENANCE_UNKNOWN_ASSET', { assetId: 'missing' }],
  ['PROVENANCE_SHA_MISMATCH', { assetSha256: '0'.repeat(64) }],
  ['PROVENANCE_FIELD_MISSING', { license: 'CC-BY-4.0' }],
  ['PROVENANCE_FIELD_MISSING', { sourceUrl: null }],
  ['ART_LICENSE_FORBIDDEN', { license: 'CC-BY-NC-4.0' }],
  ['ART_LICENSE_FORBIDDEN', { license: 'unlisted' }],
  ['ART_LICENSE_PENDING_POLICY', { license: 'GPL-3.0-or-later' }],
] as const) test(code + JSON.stringify(change), () => {
  const rows = 'omit' in change ? entries.slice(1) : [{...entries[0], ...change}, ...entries.slice(1)];
  assert.throws(() => validateEntries(pack, rows), { code });
});
test('required pack fails closed, optional legacy pack allowed', () => {
  const p = {...pack, dir: 'absent-fixture'};
  assert.throws(() => provenance(p), {code:'PROVENANCE_FILE_MISSING'});
  assert.equal(provenance({...p,id:'legacy'}), null);
});
test('credits cover drawn assets once in stable order and reject pending release', () => {
  const film = loadFilm('examples/films/m2-plant.json','assets');
  const frames = sampleAll(film);
  const a = credits(film, frames);
  assert.equal(JSON.stringify(a), JSON.stringify(credits(film, [...frames].reverse())));
  assert.equal(a.assets.length, new Set(frames.flatMap(f => f.sprites.map(s => s.asset))).size);
  assert.throws(() => credits(film, frames, true), {code:'RELEASE_BLOCKED'});
});
