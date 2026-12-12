import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadFilm } from '../schema/film.ts';
import { sampleFrame } from './sample.ts';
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
