import test from 'node:test';
import assert from 'node:assert/strict';
import { postureCandidates } from './posture.ts';
test('preserve authored push search order, squat first then lean', () => {
  assert.deepEqual(postureCandidates({squatRatios:[0.04,0.12],leanScales:[0,1]}),[
    {squatRatio:0.04,leanScale:0},{squatRatio:0.04,leanScale:1},
    {squatRatio:0.12,leanScale:0},{squatRatio:0.12,leanScale:1},
  ]);
});

import { loadFilm, validateFilm } from '../schema/film.ts';
import { contactWorld } from './character.ts';
import { segmentAt } from './props.ts';
test('low reach locks both feet and engages every ground prop, including scaled cast', () => {
  const base = loadFilm('examples/films/m1-low-place.json','assets');
  for (const factor of [1,0.98]) {
    const data = structuredClone(base.data);
    for (const c of data.characters) c.scale *= factor;
    const film = validateFilm(data,base.packs,base.rigs,base.clips);
    for (const [ci,c] of data.characters.entries()) {
      const rig = film.rigs.get(c.pack)!;
      const held = new Set<string>();
      for (let f=0; f<data.output.durationFrames; f++) {
        for (const g of rig.data.ground) {
          const a = contactWorld(film,ci,0,g), b = contactWorld(film,ci,f,g);
          assert.ok(Math.hypot(a[0]-b[0],a[1]-b[1])<=0.5);
        }
        for (const p of data.props) if (segmentAt(film,p.id,f).holders.some(h=>h.ci===ci)) held.add(p.asset);
      }
      assert.equal(held.size,2);
    }
  }
  const bad = structuredClone(base.data);
  const t = bad.timeline.find(t=>t.bind.place)!;
  t.bind.place!.x = bad.characters.find(c=>c.id===t.character)!.x;
  assert.throws(()=>validateFilm(bad,base.packs,base.rigs,base.clips),/REACH_INFEASIBLE: .*dx.*lean.*squat/);
});
