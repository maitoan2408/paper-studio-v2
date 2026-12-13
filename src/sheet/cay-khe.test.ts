import { sampleAll, sceneFramesSha256 } from '../render/render.ts';
import { auditFilmOverlaps } from '../audit/overlap-oracle.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readJsonFile } from '../core/errors.ts';
import { svgOutlinePoints } from '../core/outline.ts';
import { loadArtPack } from '../schema/art-pack.ts';
import { loadFilm, loadPackMotion } from '../schema/film.ts';
import { provenance } from '../schema/provenance.ts';
import { parseSheet } from './spec.ts';
import { buildPanel, sampled } from './build.ts';

test('Cây khế has a self-contained cast, independent silhouettes and stable grips', () => {
  const pack = loadArtPack('assets/cay-khe');
  const cast = loadPackMotion(pack).rig!.data.characters;
  assert.deepEqual(cast.map(c => c.id), ['nguoi-em','vo-em','nguoi-anh','vo-anh']);
  assert.equal(provenance(pack)?.entries.size, pack.assets.size);
  const faces = new Set<string>();
  for (const c of cast) {
    const head = c.skin.head!;
    for (const id of [head.default, ...Object.values(head.variants!)]) faces.add(pack.assets.get(id)!.sha256);
    for (const side of ['l','r']) {
      const hand = c.skin['hand.'+side]!;
      const offsets = [hand.default,...Object.values(hand.variants!)].map(id => {
        const a = pack.assets.get(id)!;
        return a.anchors.grip!.map((v,i) => v-a.pivot[i]!);
      });
      assert.equal(offsets.length,4);
      for (const offset of offsets) assert.deepEqual(offset, offsets[0]);
    }
  }
  assert.equal(faces.size,12);
  for (const a of pack.assets.values()) {
    assert.doesNotMatch(a.id,/^(tam|lan)-/);
    assert.ok(svgOutlinePoints(a.absPath).length >= 3);
  }
  for (const id of ['chim-than','khe-chin','tui-ba-gang','tui-lon']) assert.ok(pack.assets.has(id));
});

test('Cây khế sheets resolve all poses in the engine without missing art', () => {
  for (const id of ['cay-khe','cay-khe-poses']) {
    const sheet = parseSheet(readJsonFile('sheets/'+id+'.json'));
    assert.equal(new Set(sheet.panels.map(p => p.character)).size,4);
    for (const panel of sheet.panels) {
      const built = buildPanel(panel,new Map());
      assert.equal(built.pack,'cay-khe');
      assert.deepEqual(built.missing,[]);
      assert.ok(sampled(built).sprites.length >= 15);
    }
  }
});

test('Cây khế ensemble uses only story art and renders a stable scene', () => {
  const film = loadFilm('stories/cay-khe/cay-khe.json','assets');
  assert.deepEqual(film.data.packs.map(p => p.id), ['cay-khe']);
  assert.equal(auditFilmOverlaps(film).passed, true);
  assert.equal(sceneFramesSha256(sampleAll(film)), '4155e3fb2d8ab4db14cafe13e6ea5d0cdf9be1d30a917347c83ebd442455d9e9');
});
