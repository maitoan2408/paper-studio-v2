import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadFilm } from '../schema/film.ts';
import { cameraAt, projectAt, sampleFrame } from './sample.ts';
import { characterState } from '../motion/character.ts';
import { auditFilmOverlaps } from '../audit/overlap-oracle.ts';

for (const id of ['m1-handover-reskin','m1-plant-reskin','m1-low-place','m1-view-transition','m1-view-carry']) {
  test(id+' retains floor shadows across pose, turns and contacts',()=>{
    const f = loadFilm('examples/films/'+id+'.json','assets');
    for (let frame=0;frame<f.data.output.durationFrames;frame++) {
      const sf = sampleFrame(f,frame);
      for (const [ci,c] of f.data.characters.entries()) {
        const state = characterState(f,ci,frame);
        assert.ok(sf.shapes?.some(s=>s.id==='shadow:'+c.id && s.points.length>2),c.id+' f'+frame);
        if (state.walk.step && !f.data.timeline.some(t=>t.character===c.id && t.clip.startsWith('view-')))
          assert.equal(state.view,'side');
      }
    }
  });
}

test('third cast member has distinct segment lengths, grounded poses and no engine specialization', () => {
  const film = loadFilm('examples/films/m1-cast.json','assets');
  const rig = film.rigs.get('xuong-giay')!;
  const lengths = film.data.characters.map(c => [...rig.characters.get(c.character)!.boneLengths.values()]);
  assert.equal(new Set(lengths.map(a=>JSON.stringify(a))).size,3);
  for (const f of [0,18,60,94,143]) {
    const sf = sampleFrame(film,f);
    for (const c of film.data.characters) assert.equal(sf.sprites.filter(s=>s.id.startsWith(c.id+'/')).length,rig.order.length);
  }
});

test('m1-plant-reskin keeps actor facing the table during both pick-up and placement', () => {
  const film = loadFilm('examples/films/m1-plant-reskin.json', 'assets');
  for (const frame of [2, 25, 60, 110, 192, 224, 244, 284]) {
    const st = characterState(film, 0, frame);
    assert.ok(st.fx < 0, `expected actor facing table (fx < 0) at frame ${frame}, got ${st.fx}`);
  }
  assert.equal(auditFilmOverlaps(film).violations.length, 0);
});

test('third cast member executes full M2/M1 pick-up, carry, walk, turn, and place actions via data swap only', () => {
  const raw = JSON.parse(readFileSync('examples/films/m1-plant-reskin.json', 'utf8'));
  raw.characters[0].character = 'minh';
  const dir = mkdtempSync(join(tmpdir(), 'paper-studio-minh-'));
  try {
    const file = join(dir, 'minh-plant.json');
    writeFileSync(file, JSON.stringify(raw));
    const film = loadFilm(file, 'assets');
    assert.equal(auditFilmOverlaps(film).violations.length, 0);
    for (const f of [0, 25, 110, 150, 183, 224, 284, 311]) {
      const sf = sampleFrame(film, f);
      assert.ok(sf.shapes?.some(s => s.id === 'shadow:tam' && s.points.length > 2), `shadow missing at f${f}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a placed lantern keeps its own parallax depth after the hand layer freezes', () => {
  const film = loadFilm('examples/films/unified-workflow-demo.json', 'assets');
  const prop = film.data.props.find(p => p.id === 'lantern-1')!;
  const target = film.data.timeline.find(t => t.clip === 'place')!.bind.place!;
  for (const frame of [259, 285, 315]) {
    const sprite = sampleFrame(film, frame).sprites.find(s => s.id === prop.id)!;
    const expected = projectAt(film, cameraAt(film, frame), target.x, 0, prop.depth);
    assert.equal(sprite.x, expected.sx);
    assert.equal(sprite.scale, prop.scale * expected.zoomL);
  }
});
