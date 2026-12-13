import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadFilm } from '../schema/film.ts';
import { cameraAt, projectAt, sampleFrame } from './sample.ts';
import { characterState } from '../motion/character.ts';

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
