import test from 'node:test';
import assert from 'node:assert/strict';
import { loadArtPack } from './art-pack.ts';
import { validateRig } from './rig.ts';
import { validateAction } from './action.ts';
import { loadFilm, validateFilm } from './film.ts';
import { sampleFrame } from '../scene/sample.ts';
import { characterPose } from '../motion/timeline.ts';
import { readJsonFile } from '../core/errors.ts';

const pack = loadArtPack('assets/xuong-giay');
function fixture() {
  const d = readJsonFile(pack.dir + '/rig.json') as any;
  d.nearSide = 'r';
  delete d.gait.view;
  d.views = {default:'front',list:{front:{variants:{},z:{}},side:{variants:{head:'side'},z:{'hand@far':-2,'hand@near':2}}}};
  for (const c of d.characters) c.views = c.id === 'tam' ? ['front','side'] : ['front'];
  return d;
}
for (const [code, change] of [
  ['RIG_VIEW_UNKNOWN',(d:any) => d.views.default='missing'],
  ['RIG_VIEW_BAD_KEY',(d:any) => d.views.list.side.z['unknown@far']=1],
  ['RIG_VIEW_DEFAULT_UNDECLARED',(d:any) => d.characters[0].views=['side']],
  ['RIG_VIEW_INCOMPLETE',(d:any) => d.views.list.side.variants.head='absent'],
  ['RIG_VIEW_GEOMETRY',(d:any) => d.characters[0].rest['thigh.l']=30],
] as const) test(code, () => {
  const d = fixture();
  change(d);
  assert.throws(() => validateRig(d,pack),{code});
});

function setup() {
  const f = loadFilm('examples/films/m3-run-stop.json','assets');
  const rig = validateRig(fixture(),pack);
  const clip = validateAction({schemaVersion:1,id:'change',rig:rig.data.id,events:[],requires:{},channels:[
    {prop:'view',mode:'absolute',keys:[{t:0,v:'front'},{t:0.5,v:'side'}]},
    {prop:'layer',bone:'hand.l',mode:'absolute',keys:[{t:0,v:'default'},{t:0.8,v:'near'}]},
  ]},rig);
  const data = {...f.data,camera:{keys:f.data.camera.keys.slice(0,1)},output:{...f.data.output,durationFrames:48},walks:[],turns:[],timeline:[]};
  const rigs = new Map(f.rigs).set(pack.id,rig);
  const clips = new Map(f.clips).set(pack.id,new Map([[clip.id,clip]]));
  return (extra:object) => validateFilm({...data,...extra},f.packs,rigs,clips);
}
test('view persists, layer is temporary, seek order independent, missing capability rejected', () => {
  const build = setup();
  const item = {character:'tam',start:0,durationFrames:11,clip:'change',bind:{}};
  assert.throws(() => build({timeline:[{...item,character:'lan'}]}),{code:'ACTION_CAPABILITY_MISSING'});
  const f = build({timeline:[item]});
  for (const frame of [11,8,4,7,20,7]) {
    const ids = sampleFrame(f,frame).sprites.map(s => s.id);
    assert.equal(ids.indexOf('tam/hand.l') < ids.indexOf('tam/torso'), frame >= 5 && (frame < 8 || frame > 10));
    assert.equal(characterPose(f,0,frame).variants.get('head'),frame >= 5 ? 'side' : undefined);
  }
});
for (const facing of ['left','right']) for (const durationFrames of [8,9]) test('flip layer ' + facing + durationFrames, () => {
  const build = setup();
  const f = build({characters:[{...build({}).data.characters[0],facing,view:'side'}],
    turns:[{character:'tam',start:2,face:facing==='right'?'left':'right',durationFrames}]});
  const near = Array.from({length:16},(_,i) => {
    const ss = sampleFrame(f,i).sprites;
    const ix = (b:string) => ss.findIndex(s => s.id === 'tam/'+b);
    const right = ss[ix('torso')]!.scaleX > 0;
    assert.equal(ix('hand.r') > ix('torso'),right);
    assert.equal(ix('hand.l') > ix('torso'),!right);
    return right;
  });
  assert.equal(near.filter((v,i) => i && near[i-1] !== v).length,1);
});
